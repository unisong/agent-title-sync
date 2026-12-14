import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MAX_LOG_BYTES = 512 * 1024;
const DESKTOP_LOG = /^codex-desktop-([\da-f-]{36})-\d+-t0-.*\.log$/i;

function desktopLogRoots() {
  const local = process.env.LOCALAPPDATA;
  if (!local) return [];
  return [
    path.join(local, 'Packages', 'OpenAI.Codex_2p2nqsd0c76g0', 'LocalCache', 'Local', 'Codex', 'Logs'),
    path.join(local, 'Codex', 'Logs'),
  ];
}

function logTail(file) {
  const descriptor = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(descriptor).size;
    const buffer = Buffer.alloc(Math.min(size, MAX_LOG_BYTES));
    const count = fs.readSync(descriptor, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8', 0, count).split('\n');
  } finally {
    fs.closeSync(descriptor);
  }
}

function matchesGeneration(root, sessionId, indexedAt) {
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
      for (const line of logTail(path.join(folder, name))) {
        if (!line.includes('feature=thread_title ') && !line.includes('method=thread/name/set ')) continue;
        const at = Date.parse(line.split(' ', 1)[0]);
        if (!Number.isFinite(at) || Math.abs(at - indexedAt) > 1000) continue;
        if (/^\S+ info \[ephemeral-generation\] ephemeral_generation_token_usage /.test(line) && line.includes('feature=thread_title ') && /\bstatus=success\b/.test(line)) {
          generated.push({ at, instance });
        }
        if (/^\S+ info \[AppServerConnection\] response_routed /.test(line) && line.includes('method=thread/name/set ')) {
          writes.push({ at, instance, line });
        }
      }
    }
  }
  if (generated.length !== 1 || writes.length !== 1) return false;
  const [write] = writes;
  const duration = Number(write.line.match(/\bdurationMs=(\d+)\b/)?.[1]);
  const started = write.at - duration;
  return generated[0].instance === write.instance && write.line.includes(`conversationId=${sessionId} `) &&
    write.line.includes('errorCode=null ') && write.line.includes('originWebcontentsId=null ') &&
    started >= generated[0].at - 1 && started - generated[0].at <= 100 &&
    indexedAt >= started - 1 && indexedAt <= write.at + 1;
}

export function desktopTitleSource(codexDir, sessionId, indexedAt) {
  let database;
  try {
    database = new DatabaseSync(path.join(codexDir, '.codex-global-state.sqlite'), { readOnly: true });
    const key = `manually-named-thread:${JSON.stringify(['local', null, sessionId])}`;
    if (database.prepare('SELECT 1 FROM settings WHERE key = ? LIMIT 1').get(key)) return 'manual';
    if (desktopLogRoots().some(root => matchesGeneration(root, sessionId, indexedAt))) return 'automatic';
  } catch {
    return 'unknown';
  } finally {
    database?.close();
  }
  return 'unknown';
}
