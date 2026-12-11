import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../config.mjs';
import { parseTitlePrefix } from '../title-utils.mjs';

export function getWorkbuddyRoots(includeAi = true) {
  const home = os.homedir();
  const roots = [
    { variant: 'workbuddy', dir: path.join(home, '.workbuddy') },
    { variant: 'codebuddy', dir: path.join(home, '.codebuddy') },
  ];
  if (includeAi) {
    roots.push({ variant: 'workbuddy-ai', dir: path.join(home, '.workbuddy-ai') });
  }
  return roots.filter((r) => fs.existsSync(r.dir));
}

function openWbDb(dir, readOnly = true) {
  for (const name of ['workbuddy.db', 'codebuddy.db']) {
    const dbPath = path.join(dir, name);
    if (!fs.existsSync(dbPath)) continue;
    const db = new DatabaseSync(dbPath, readOnly ? { readOnly: true } : {});
    try { db.exec('PRAGMA busy_timeout = 5000'); } catch {}
    return db;
  }
  return null;
}

function findWbTranscript(rootDir, sessionId, hintPath = '') {
  if (hintPath && fs.existsSync(hintPath)) return hintPath;
  const projDir = path.join(rootDir, 'projects');
  if (!fs.existsSync(projDir)) return '';
  const target = `${sessionId}.jsonl`;
  for (const p of fs.readdirSync(projDir, { withFileTypes: true })) {
    if (!p.isDirectory()) continue;
    const candidate = path.join(projDir, p.name, target);
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

function stripSystemReminders(text) {
  return String(text || '')
    .replace(/<system-reminder[^>]*>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<user_info>[\s\S]*?<\/user_info>/gi, '')
    .replace(/<\/?user_query>/gi, '')
    .trim();
}

function extractText(content) {
  if (typeof content === 'string') return stripSystemReminders(content);
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      if (typeof b === 'string') return stripSystemReminders(b);
      if (b && (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text') && typeof b.text === 'string') {
        return stripSystemReminders(b.text);
      }
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function parseWbTranscript(fp) {
  const userMessages = [];
  let lastAssistant = '';
  if (!fp || !fs.existsSync(fp)) return { userMessages, lastAssistant };
  try {
    const lines = fs.readFileSync(fp, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const role = o.role || o.message?.role || o.type;
      const content = o.content !== undefined ? o.content : o.message?.content;
      if (role === 'user') {
        const txt = extractText(content);
        if (txt) userMessages.push(txt);
      } else if (role === 'assistant') {
        const txt = extractText(content);
        if (txt) lastAssistant = txt;
      }
    }
  } catch {}
  return { userMessages, lastAssistant };
}

export async function listSessions({ limit = 30 } = {}) {
  const cfg = loadConfig();
  const includeAi = cfg?.agents?.workbuddy?.includeWorkbuddyAi !== false;
  const roots = getWorkbuddyRoots(includeAi);
  const all = [];

  for (const root of roots) {
    const db = openWbDb(root.dir, true);
    if (!db) continue;
    try {
      const rows = db
        .prepare(
          `SELECT id, cwd, title, custom_title, status, updated_at
           FROM sessions
           WHERE deleted_at IS NULL AND COALESCE(status, '') != 'archived'
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .all(limit);
      for (const r of rows) {
        const displayTitle = r.custom_title || r.title || '';
        const { status: prefixStatus, coreTitle } = parseTitlePrefix(displayTitle);
        const mappedStatus =
          prefixStatus ||
          (r.status === 'error' ? 'error' : r.status === 'running' ? 'running' : '');
        all.push({
          agent: 'workbuddy',
          variant: root.variant,
          id: r.id,
          title: displayTitle,
          coreTitle,
          status: mappedStatus,
          cwd: r.cwd || '',
          updatedAt: Number(r.updated_at || Date.now()),
          transcriptPath: findWbTranscript(root.dir, r.id),
        });
      }
    } catch {}
    finally {
      db.close();
    }
  }

  all.sort((a, b) => b.updatedAt - a.updatedAt);
  return all.slice(0, limit);
}

export async function readContext(sessionId, hint = {}) {
  const roots = getWorkbuddyRoots(true);
  for (const root of roots) {
    const db = openWbDb(root.dir, true);
    if (!db) continue;
    let row = null;
    try {
      row = db.prepare('SELECT id, cwd, title, custom_title, status FROM sessions WHERE id = ?').get(sessionId);
    } catch {}
    finally {
      db.close();
    }
    if (row) {
      const fp = findWbTranscript(root.dir, sessionId, hint.transcriptPath);
      const { userMessages, lastAssistant } = parseWbTranscript(fp);
      if (hint.prompt && (!userMessages.length || userMessages[userMessages.length - 1] !== hint.prompt)) {
        userMessages.push(hint.prompt);
      }
      return {
        sessionId,
        variant: root.variant,
        rawTitle: row.custom_title || row.title || hint.currentTitle || '',
        userMessages,
        assistantMessage: lastAssistant,
        cwd: row.cwd || hint.cwd || '',
        transcriptPath: fp,
      };
    }
  }
  // Fallback if session hasn't flushed to DB yet
  const fp = hint.transcriptPath || '';
  const { userMessages, lastAssistant } = parseWbTranscript(fp);
  if (hint.prompt && (!userMessages.length || userMessages[userMessages.length - 1] !== hint.prompt)) {
    userMessages.push(hint.prompt);
  }
  return {
    sessionId,
    rawTitle: hint.currentTitle || '',
    userMessages,
    assistantMessage: lastAssistant,
    cwd: hint.cwd || '',
    transcriptPath: fp,
  };
}

export async function writeTitle(sessionId, newTitle) {
  if (!sessionId) return { ok: false, error: 'Missing WorkBuddy sessionId' };
  const roots = getWorkbuddyRoots(true);
  let updated = false;
  const errors = [];

  for (const root of roots) {
    const db = openWbDb(root.dir, false);
    if (!db) continue;
    try {
      const info = db
        .prepare('UPDATE sessions SET custom_title = ?, title = ? WHERE id = ?')
        .run(newTitle, newTitle, sessionId);
      if (info.changes > 0) updated = true;
    } catch (err) {
      errors.push(`${root.variant}: ${err.message}`);
    } finally {
      db.close();
    }
  }

  return {
    ok: updated,
    error: updated ? undefined : errors.join('; ') || `WorkBuddy session ${sessionId} not found in DB`,
  };
}
