import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseTitlePrefix } from '../title-utils.mjs';

export function getOpenCodeDbPath() {
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg) {
    const p = path.join(xdg, 'opencode', 'opencode.db');
    if (fs.existsSync(p)) return p;
  }
  return path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
}

function openDb(readOnly = true) {
  const dbPath = getOpenCodeDbPath();
  if (!fs.existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, readOnly ? { readOnly: true } : {});
  try { db.exec('PRAGMA busy_timeout = 5000'); } catch {}
  return db;
}

function readMessagesForSession(db, sessionId) {
  const userMessages = [];
  let lastAssistant = '';
  try {
    const msgs = db
      .prepare('SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created ASC')
      .all(sessionId);
    const parts = db
      .prepare('SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC')
      .all(sessionId);

    const textByMsg = new Map();
    for (const p of parts) {
      let obj;
      try { obj = JSON.parse(p.data); } catch { continue; }
      if (obj?.type === 'text' && typeof obj.text === 'string' && obj.text.trim()) {
        const list = textByMsg.get(p.message_id) || [];
        list.push(obj.text.trim());
        textByMsg.set(p.message_id, list);
      }
    }

    for (const m of msgs) {
      let obj;
      try { obj = JSON.parse(m.data); } catch { continue; }
      const role = obj?.role;
      const text = (textByMsg.get(m.id) || []).join('\n').trim();
      if (!text) continue;
      if (role === 'user') userMessages.push(text);
      else if (role === 'assistant') lastAssistant = text;
    }
  } catch {
    // schema variance fallback
  }
  return { userMessages, lastAssistant };
}

function titleSource(title) {
  return !title || /^New session - \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(title) ? 'automatic' : 'unknown';
}

export async function listSessions({ limit = 30 } = {}) {
  const db = openDb(true);
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        `SELECT id, directory, title, time_updated
         FROM session
         WHERE time_archived IS NULL AND COALESCE(parent_id, '') = ''
         ORDER BY time_updated DESC
         LIMIT ?`,
      )
      .all(limit);
    return rows.map((r) => {
      const displayTitle = r.title || '';
      const { status, coreTitle } = parseTitlePrefix(displayTitle);
      return {
        agent: 'opencode',
        id: r.id,
        title: displayTitle,
        titleSource: titleSource(displayTitle),
        coreTitle,
        status,
        cwd: r.directory || '',
        updatedAt: Number(r.time_updated || Date.now()),
        transcriptPath: getOpenCodeDbPath(),
      };
    });
  } finally {
    db.close();
  }
}

function retryGuard(hint) {
  return hint.automaticRetry ? " AND time_archived IS NULL AND COALESCE(parent_id, '') = ''" : '';
}

export function readTitle(sessionId, hint = {}) {
  const db = openDb(true);
  if (!db) throw new Error('OpenCode database not found');
  try {
    const row = db.prepare('SELECT title FROM session WHERE id = ?' + retryGuard(hint)).get(sessionId);
    if (!row) throw new Error(`OpenCode session ${sessionId} not found`);
    return { rawTitle: row.title || '', titleSource: titleSource(row.title) };
  } finally {
    db.close();
  }
}

export async function readContext(sessionId, hint = {}) {
  const db = openDb(true);
  if (!db) {
    return {
      sessionId,
      rawTitle: hint.currentTitle || '',
      userMessages: hint.prompt ? [hint.prompt] : [],
      assistantMessage: '',
      cwd: hint.cwd || '',
      ...(hint.automaticRetry ? { offline: true } : {}),
    };
  }
  try {
    const row = db
      .prepare('SELECT id, directory, title FROM session WHERE id = ?' + retryGuard(hint))
      .get(sessionId);
    if (!row && hint.automaticRetry) return { sessionId, rawTitle: '', offline: true };
    const { userMessages, lastAssistant } = readMessagesForSession(db, sessionId);
    if (hint.prompt && (!userMessages.length || userMessages[userMessages.length - 1] !== hint.prompt)) {
      userMessages.push(hint.prompt);
    }
    return {
      sessionId,
      rawTitle: row ? row.title || '' : hint.currentTitle || '',
      titleSource: row ? titleSource(row.title) : 'unknown',
      userMessages,
      assistantMessage: lastAssistant,
      cwd: row?.directory || hint.cwd || '',
      transcriptPath: getOpenCodeDbPath(),
    };
  } finally {
    db.close();
  }
}

export async function writeTitle(sessionId, newTitle, hint = {}) {
  if (!sessionId) return { ok: false, error: 'Missing OpenCode sessionId' };
  const db = openDb(false);
  if (!db) return { ok: false, error: 'OpenCode database not found' };
  try {
    const info = db.prepare('UPDATE session SET title = ? WHERE id = ?' + retryGuard(hint) + " AND (? IS NULL OR COALESCE(title, '') = ?)")
      .run(newTitle, sessionId, hint.expectedTitle ?? null, hint.expectedTitle ?? null);
    if (!info.changes && hint.expectedTitle !== undefined && db.prepare('SELECT 1 FROM session WHERE id = ?').get(sessionId)) {
      return { ok: false, titleChanged: true, error: 'Title changed before write' };
    }
    return { ok: info.changes > 0, error: info.changes > 0 ? undefined : `OpenCode session ${sessionId} not found` };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  } finally {
    db.close();
  }
}
