import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getSessionRecord } from '../config.mjs';
import { parseTitlePrefix } from '../title-utils.mjs';
import { decompressZstdFrames } from './dsh.mjs';

export const CODEX_DIR = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
export const CODEX_DB_PATH = path.join(CODEX_DIR, 'state_5.sqlite');
export const CODEX_INDEX_PATH = path.join(CODEX_DIR, 'session_index.jsonl');
const CODEX_ARCHIVED_DIR = path.join(CODEX_DIR, 'archived_sessions');

function openDb(readOnly = true, timeout = 5000) {
  if (!fs.existsSync(CODEX_DB_PATH)) return null;
  const db = new DatabaseSync(CODEX_DB_PATH, readOnly ? { readOnly: true } : {});
  try { db.exec(`PRAGMA busy_timeout = ${timeout}`); } catch {}
  return db;
}

function readIndexMap() {
  const map = new Map();
  if (!fs.existsSync(CODEX_INDEX_PATH)) return map;
  try {
    const lines = fs.readFileSync(CODEX_INDEX_PATH, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const o = JSON.parse(line);
        if (o?.id && typeof o.thread_name === 'string') {
          map.set(o.id, o.thread_name);
        }
      } catch {}
    }
  } catch {}
  return map;
}

function extractTextBlocks(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      if (typeof b === 'string') return b;
      if (b && typeof b.text === 'string') return b.text;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function stripWinLongPrefix(p) {
  return String(p || '').replace(/^\\\\\?\\/, '');
}

function cleanCodexUserText(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('# AGENTS.md') || s.startsWith('<environment_context>') || s.startsWith('<turn_aborted>')) return '';
  // Strip Codex desktop clipboard/file attachment preamble if followed by actual request
  if (/^#\s*Files mentioned by the user:/i.test(s)) {
    const stripped = s
      .replace(/^#\s*Files mentioned by the user:[\s\S]*?(?=\n(?![#\s-]|codex-clipboard)[^\n]+)/i, '')
      .trim();
    if (stripped && !/^##\s*codex-clipboard/i.test(stripped)) s = stripped;
  }
  return s.trim();
}

function resolveRolloutPath(rawPath, sessionId) {
  const clean = stripWinLongPrefix(rawPath);
  if (clean && fs.existsSync(clean)) return clean;
  if (sessionId && fs.existsSync(CODEX_ARCHIVED_DIR)) {
    try {
      for (const f of fs.readdirSync(CODEX_ARCHIVED_DIR)) {
        if (f.includes(sessionId)) return path.join(CODEX_ARCHIVED_DIR, f);
      }
    } catch {}
  }
  return clean;
}

export function parseRollout(filePath, sessionId = '') {
  filePath = resolveRolloutPath(filePath, sessionId);
  const userMessages = [];
  let lastAssistant = '';
  if (!filePath || !fs.existsSync(filePath)) return { userMessages, lastAssistant };

  const st = fs.statSync(filePath);
  let lines;
  if (filePath.endsWith('.zst') || filePath.endsWith('.zstd')) {
    try {
      lines = decompressZstdFrames(fs.readFileSync(filePath)).split('\n');
    } catch {
      return { userMessages, lastAssistant };
    }
  } else if (st.size <= 24 * 1024 * 1024) {
    lines = fs.readFileSync(filePath, 'utf8').split('\n');
  } else {
    const maxBytes = 1024 * 1024;
    const fd = fs.openSync(filePath, 'r');
    try {
      const h = Buffer.alloc(maxBytes);
      const t = Buffer.alloc(maxBytes);
      fs.readSync(fd, h, 0, maxBytes, 0);
      fs.readSync(fd, t, 0, maxBytes, Math.max(0, st.size - maxBytes));
      lines = [...h.toString('utf8').split('\n').slice(0, -1), ...t.toString('utf8').split('\n').slice(1)];
    } finally {
      fs.closeSync(fd);
    }
  }

  for (const line of lines) {
    if (!line) continue;
    if (!line.includes('user_message') && !line.includes('agent_message') && !line.includes('response_item')) {
      continue;
    }
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'event_msg' && o.payload) {
      if (o.payload.type === 'user_message' && typeof o.payload.message === 'string') {
        const msg = cleanCodexUserText(o.payload.message);
        if (msg) userMessages.push(msg);
      } else if (o.payload.type === 'agent_message' && typeof o.payload.message === 'string') {
        const msg = o.payload.message.trim();
        if (msg) lastAssistant = msg;
      }
    } else if (o.type === 'response_item' && o.payload?.type === 'message') {
      const role = o.payload.role;
      const text = extractTextBlocks(o.payload.content);
      if (role === 'user') {
        const msg = cleanCodexUserText(text);
        if (msg && !userMessages.includes(msg)) userMessages.push(msg);
      } else if (role === 'assistant' && text) {
        lastAssistant = text;
      }
    }
  }
  return { userMessages, lastAssistant };
}

function titleInfo(row, indexedName) {
  const name = row?.name || indexedName;
  const rawTitle = name || row?.title || row?.first_user_message || '';
  const prompt = name && name === row?.first_user_message?.trim();
  const needsSync = Boolean(name && (indexedName !== name || (row && !row.name)));
  return { rawTitle, titleSource: !name ? 'automatic' : prompt ? 'prompt' : 'unknown', needsSync };
}

export function isDesktopThread(sessionId, transcriptPath) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sessionId)) return false;
  if (process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE === 'Codex Desktop' && process.env.CODEX_THREAD_ID === sessionId) return true;
  if (!transcriptPath) return false;
  let descriptor;
  try {
    descriptor = fs.openSync(transcriptPath, 'r');
    const buffer = Buffer.alloc(2048);
    const length = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    const meta = buffer.toString('utf8', 0, length).split('\n', 1)[0];
    return meta.includes('"type":"session_meta"') && meta.includes(`"id":"${sessionId}"`) &&
      meta.includes('"originator":"Codex Desktop"');
  } catch {
    return false;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

export function readTitle(sessionId, hint = {}) {
  const db = openDb(true, hint.immediate ? 120 : 5000);
  try {
    const row = db?.prepare('SELECT * FROM threads WHERE id = ?').get(sessionId);
    const info = titleInfo(row, readIndexMap().get(sessionId));
    return { ...info, createdAt: row?.created_at * 1000 || 0 };
  } finally {
    db?.close();
  }
}

export async function listSessions({ limit = 30 } = {}) {
  const db = openDb(true);
  if (!db) return [];
  const indexMap = readIndexMap();
  try {
    const rows = db
      .prepare(
        `SELECT id, rollout_path, cwd, title, name, first_user_message, updated_at, updated_at_ms, archived
         FROM threads
         WHERE COALESCE(archived, 0) = 0
           AND (COALESCE(has_user_event, 1) = 1 OR COALESCE(name, '') != '' OR COALESCE(title, '') != '')
         ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC
         LIMIT ?`,
      )
      .all(limit);

    return rows.map((r) => {
      const { rawTitle: displayTitle, titleSource } = titleInfo(r, indexMap.get(r.id));
      const { status, coreTitle } = parseTitlePrefix(displayTitle);
      const ts = r.updated_at_ms || (r.updated_at ? r.updated_at * 1000 : Date.now());
      return {
        agent: 'codex',
        id: r.id,
        title: displayTitle,
        titleSource,
        coreTitle,
        status,
        cwd: stripWinLongPrefix(r.cwd || ''),
        updatedAt: Number(ts),
        transcriptPath: stripWinLongPrefix(r.rollout_path || ''),
      };
    });
  } finally {
    db.close();
  }
}

export async function readContext(sessionId, hint = {}) {
  const db = openDb(true);
  let row = null;
  if (db) {
    try {
      row = db
        .prepare('SELECT id, rollout_path, cwd, title, name, first_user_message FROM threads WHERE id = ?')
        .get(sessionId);
    } finally {
      db.close();
    }
  }
  const indexMap = readIndexMap();
  const rolloutPath = hint.transcriptPath || row?.rollout_path || '';
  const { userMessages, lastAssistant } = parseRollout(rolloutPath, sessionId);
  if (userMessages.length === 0 && row?.first_user_message) {
    const cleaned = cleanCodexUserText(row.first_user_message) || row.first_user_message;
    userMessages.push(cleaned);
  }
  if (hint.prompt && (!userMessages.length || userMessages[userMessages.length - 1] !== hint.prompt)) {
    userMessages.push(hint.prompt);
  }
  return {
    sessionId,
    ...titleInfo(row, indexMap.get(sessionId)),
    userMessages,
    assistantMessage: lastAssistant,
    cwd: row?.cwd || hint.cwd || '',
    transcriptPath: rolloutPath,
  };
}

export async function writeTitle(sessionId, newTitle, hint = {}) {
  if (!sessionId) return { ok: false, error: 'Missing Codex sessionId' };
  const results = { index: false, db: false };
  let db;
  try {
    db = openDb(false, hint.immediate ? 120 : 5000);
    if (db) db.exec('BEGIN IMMEDIATE');
    const row = db?.prepare('SELECT name,title,first_user_message FROM threads WHERE id = ?').get(sessionId);
    const indexedName = readIndexMap().get(sessionId);
    const { rawTitle } = titleInfo(row, indexedName);
    const conflict = row?.name && indexedName && row.name !== indexedName &&
      indexedName !== getSessionRecord('codex', sessionId)?.lastWrittenTitle;
    if (hint.expectedTitle !== undefined && (rawTitle !== hint.expectedTitle || conflict)) {
      return { ok: false, titleChanged: true, error: 'Title changed before write' };
    }
    if (row) {
      if (hint.lifecycle && row.name !== newTitle && db.prepare('PRAGMA table_info(threads)').all().some(column => column.name === 'updated_at_ms')) {
        const now = Date.now();
        db.prepare(`UPDATE threads SET name = ?, updated_at = MAX(updated_at, ?),
          updated_at_ms = MAX(COALESCE(updated_at_ms, 0), ?) WHERE id = ?`)
          .run(newTitle, Math.floor(now / 1000), now, sessionId);
      } else if (row.name !== newTitle) {
        db.prepare('UPDATE threads SET name = ? WHERE id = ?').run(newTitle, sessionId);
      }
      results.db = true;
    }
    if (indexedName !== newTitle) appendIndex(sessionId, newTitle);
    results.index = true;
    if (db) db.exec('COMMIT');
    return { ok: true, ...results };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    db?.close();
  }
}

function appendIndex(sessionId, newTitle) {
  fs.mkdirSync(CODEX_DIR, { recursive: true });
  const entry = JSON.stringify({ id: sessionId, thread_name: newTitle, updated_at: new Date().toISOString() });
  const size = fs.statSync(CODEX_INDEX_PATH, { throwIfNoEntry: false })?.size;
  let needNewline = false;
  if (size) {
    const descriptor = fs.openSync(CODEX_INDEX_PATH, 'r');
    try {
      const last = Buffer.alloc(1);
      fs.readSync(descriptor, last, 0, 1, size - 1);
      needNewline = last[0] !== 0x0a;
    } finally {
      fs.closeSync(descriptor);
    }
  }
  fs.appendFileSync(CODEX_INDEX_PATH, (needNewline ? '\n' : '') + entry + '\n', 'utf8');
}
