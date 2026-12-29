import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const LOG_CHUNK_BYTES = 512 * 1024;
const logCache = new Map();
const DESKTOP_LOG = /^codex-desktop-([\da-f-]{36})-\d+-t0-.*\.log$/i;

function desktopLogRoots() {
  const local = process.env.LOCALAPPDATA;
  if (!local) return [];
  return [
    path.join(local, 'Packages', 'OpenAI.Codex_2p2nqsd0c76g0', 'LocalCache', 'Local', 'Codex', 'Logs'),
    path.join(local, 'Codex', 'Logs'),
  ];
}

// Historical titles can precede the last log chunk by hours. Keep only title
// events and invalidate them whenever the Desktop app appends or rotates a log.
function titleEvents(file) {
  const { size, mtimeMs, ctimeMs } = fs.statSync(file);
  const cached = logCache.get(file);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.ctimeMs === ctimeMs) return cached.events;
  const events = [];
  function collect(line) {
    if (!line.includes('feature=thread_title ') && !line.includes('method=thread/name/set ')) return;
    const at = Date.parse(line.split(' ', 1)[0]);
    if (Number.isFinite(at)) events.push({ at, line });
  }
  const descriptor = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(size, LOG_CHUNK_BYTES));
    let partial = '';
    for (let offset = 0; offset < size;) {
      const count = fs.readSync(descriptor, buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!count) throw new Error('Codex log changed while reading');
      offset += count;
      const lines = (partial + buffer.toString('utf8', 0, count)).split('\n');
      partial = lines.pop();
      for (const line of lines) collect(line);
    }
    collect(partial);
  } finally {
    fs.closeSync(descriptor);
  }
  if (logCache.size >= 128) logCache.delete(logCache.keys().next().value);
  logCache.set(file, { size, mtimeMs, ctimeMs, events });
  return events;
}

function matchesDesktopWrite(root, sessionId, indexedAt, preview) {
  const dates = new Set([indexedAt - 1000, indexedAt + 1000].map(time => new Date(time).toISOString().slice(0, 10)));
  const generated = [];
  const writes = [];
  for (const date of dates) {
    const folder = path.join(root, ...date.split('-'));
    if (!fs.existsSync(folder)) continue;
    const files = fs.readdirSync(folder).filter(name => DESKTOP_LOG.test(name));
    if (files.length > 32) return false;
    for (const name of files) {
      const instance = name.match(DESKTOP_LOG)[1];
      for (const { at, line } of titleEvents(path.join(folder, name))) {
        if (Math.abs(at - indexedAt) > 1000) continue;
        if (/^\S+ info \[ephemeral-generation\] ephemeral_generation_token_usage /.test(line) && line.includes('feature=thread_title ') && /\bstatus=success\b/.test(line)) {
          generated.push({ at, instance });
        }
        if (/^\S+ info \[AppServerConnection\] response_routed /.test(line) && line.includes('method=thread/name/set ')) {
          writes.push({ at, instance, line });
        }
      }
    }
  }
  if (writes.length !== 1) return false;
  const [write] = writes;
  const duration = Number(write.line.match(/\bdurationMs=(\d+)\b/)?.[1]);
  const started = write.at - duration;
  if (!write.line.includes(`conversationId=${sessionId} `) || !write.line.includes('errorCode=null ') ||
      !write.line.includes('originWebcontentsId=null ') || !(indexedAt >= started - 1 && indexedAt <= write.at + 1)) return false;
  return preview || (generated.length === 1 && generated[0].instance === write.instance &&
    started >= generated[0].at - 1 && started - generated[0].at <= 100);
}

export function manuallyNamed(codexDir, sessionId) {
  let database;
  try {
    database = new DatabaseSync(path.join(codexDir, '.codex-global-state.sqlite'), { readOnly: true });
    const key = `manually-named-thread:${JSON.stringify(['local', null, sessionId])}`;
    return Boolean(database.prepare('SELECT 1 FROM settings WHERE key = ? LIMIT 1').get(key));
  } catch {
    return null;
  } finally {
    database?.close();
  }
}

export function desktopTitleSource(codexDir, sessionId, indexedAt, { preview = false } = {}) {
  const manual = manuallyNamed(codexDir, sessionId);
  if (manual === null) return 'unknown';
  if (manual) return 'manual';
  try {
    if (desktopLogRoots().some(root => matchesDesktopWrite(root, sessionId, indexedAt, preview))) return 'automatic';
  } catch { return 'unknown'; }
  return 'unknown';
}
