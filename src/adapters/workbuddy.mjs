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
        const running = r.status === 'running';
        all.push({
          agent: 'workbuddy',
          variant: root.variant,
          id: r.id,
          title: displayTitle,
          titleSource: r.custom_title ? 'manual' : 'automatic',
          coreTitle,
          status: running ? 'running' : prefixStatus || (r.status === 'error' ? 'error' : ''),
          ...(running ? { runState: 'RUN_STATE_RUNNING' } : {}),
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

export function readTitle(sessionId, hint = {}) {
  const roots = getWorkbuddyRoots(true);
  for (const root of roots) {
    if (hint.variant && hint.variant !== root.variant) continue;
    const db = openWbDb(root.dir, true);
    if (!db) continue;
    try {
      const columns = hint.automaticRetry ? 'cwd, title, custom_title, status, deleted_at' : 'cwd, title, custom_title, status';
      const row = db.prepare('SELECT ' + columns + ' FROM sessions WHERE id = ?').get(sessionId);
      if (!row) continue;
      const archived = row.deleted_at != null || row.status === 'archived';
      return {
        variant: root.variant,
        rawTitle: row.custom_title || row.title || '',
        titleSource: row.custom_title ? 'manual' : 'automatic',
        ...(row.status === 'running' ? { runState: 'RUN_STATE_RUNNING' } : {}),
        ...(archived ? { archived: true } : {}),
        cwd: row.cwd || hint.cwd || '',
        transcriptPath: findWbTranscript(root.dir, sessionId, hint.transcriptPath),
      };
    } catch (error) {
      if (hint.variant || !/no such (column|table)/i.test(error.message)) throw error;
    } finally {
      db.close();
    }
  }
  throw new Error(`WorkBuddy session ${sessionId} not found in DB`);
}

export async function readContext(sessionId, hint = {}) {
  let context;
  try {
    context = readTitle(sessionId, hint);
  } catch {
    context = { rawTitle: hint.currentTitle || '', cwd: hint.cwd || '', transcriptPath: hint.transcriptPath || '',
      ...(hint.automaticRetry ? { offline: true } : {}) };
  }
  const { userMessages, lastAssistant } = parseWbTranscript(context.transcriptPath);
  if (hint.prompt && (!userMessages.length || userMessages[userMessages.length - 1] !== hint.prompt)) {
    userMessages.push(hint.prompt);
  }
  return {
    sessionId,
    ...context,
    userMessages,
    assistantMessage: lastAssistant,
  };
}

export async function writeTitle(sessionId, newTitle, hint = {}) {
  if (!sessionId) return { ok: false, error: 'Missing WorkBuddy sessionId' };
  const roots = getWorkbuddyRoots(true);
  let updated = false;
  const errors = [];

  for (const root of roots) {
    if (hint.variant && hint.variant !== root.variant) continue;
    const db = openWbDb(root.dir, false);
    if (!db) continue;
    try {
      const batchGuard = hint.full || hint.outdatedOnly || hint.automaticRetry
        ? "AND deleted_at IS NULL AND COALESCE(status, '') NOT IN ('running', 'archived')" : '';
      const info = db.prepare(`UPDATE sessions SET custom_title = ?, title = ? WHERE id = ? ${batchGuard}
          AND (? IS NULL OR COALESCE(NULLIF(custom_title, ''), title, '') = ?)`)
        .run(newTitle, newTitle, sessionId, hint.expectedTitle ?? null, hint.expectedTitle ?? null);
      if (!info.changes && hint.expectedTitle !== undefined && db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)) {
        return { ok: false, titleChanged: true, error: 'Title changed before write' };
      }
      if (info.changes > 0) {
        updated = true;
        if (hint.expectedTitle !== undefined) break;
      }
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
