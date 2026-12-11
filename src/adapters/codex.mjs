import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseTitlePrefix } from '../title-utils.mjs';
import { decompressZstdFrames } from './dsh.mjs';

export const CODEX_DIR = path.join(os.homedir(), '.codex');
export const CODEX_DB_PATH = path.join(CODEX_DIR, 'state_5.sqlite');
export const CODEX_INDEX_PATH = path.join(CODEX_DIR, 'session_index.jsonl');
const CODEX_ARCHIVED_DIR = path.join(CODEX_DIR, 'archived_sessions');

function openDb(readOnly = true) {
  if (!fs.existsSync(CODEX_DB_PATH)) return null;
  const db = new DatabaseSync(CODEX_DB_PATH, readOnly ? { readOnly: true } : {});
  try { db.exec('PRAGMA busy_timeout = 5000'); } catch {}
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
      const displayTitle = r.name || indexMap.get(r.id) || r.title || r.first_user_message || '';
      const { status, coreTitle } = parseTitlePrefix(displayTitle);
      const ts = r.updated_at_ms || (r.updated_at ? r.updated_at * 1000 : Date.now());
      return {
        agent: 'codex',
        id: r.id,
        title: displayTitle,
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
  const rawTitle = row?.name || indexMap.get(sessionId) || row?.title || hint.currentTitle || '';
  return {
    sessionId,
    rawTitle,
    userMessages,
    assistantMessage: lastAssistant,
    cwd: row?.cwd || hint.cwd || '',
    transcriptPath: rolloutPath,
  };
}

export async function writeTitle(sessionId, newTitle) {
  if (!sessionId) return { ok: false, error: 'Missing Codex sessionId' };
  const results = { index: false, db: false };
  const errors = [];

  // 1. Append to session_index.jsonl
  try {
    fs.mkdirSync(CODEX_DIR, { recursive: true });
    const entry = JSON.stringify({
      id: sessionId,
      thread_name: newTitle,
      updated_at: new Date().toISOString(),
    });
    let needNl = false;
    if (fs.existsSync(CODEX_INDEX_PATH)) {
      const st = fs.statSync(CODEX_INDEX_PATH);
      if (st.size > 0) {
        const fd = fs.openSync(CODEX_INDEX_PATH, 'r');
        const b = Buffer.alloc(1);
        fs.readSync(fd, b, 0, 1, st.size - 1);
        fs.closeSync(fd);
        if (b[0] !== 0x0a) needNl = true;
      }
    }
    fs.appendFileSync(CODEX_INDEX_PATH, (needNl ? '\n' : '') + entry + '\n', 'utf8');
    results.index = true;
  } catch (err) {
    errors.push(`index: ${err.message}`);
  }

  // 2. Update threads.name in state_5.sqlite
  const db = openDb(false);
  if (db) {
    try {
      const info = db.prepare('UPDATE threads SET name = ? WHERE id = ?').run(newTitle, sessionId);
      results.db = info.changes > 0;
    } catch (err) {
      errors.push(`sqlite: ${err.message}`);
    } finally {
      db.close();
    }
  }

  return {
    ok: results.index || results.db,
    ...results,
    error: errors.length ? errors.join('; ') : undefined,
  };
}
