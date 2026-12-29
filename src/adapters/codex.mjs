import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { getSessionRecord } from '../config.mjs';
import { isStatusTitle, parseTitlePrefix } from '../title-utils.mjs';
import { hasManualLock } from '../title-policy.mjs';
import { desktopTitleSource, manuallyNamed } from './codex-desktop.mjs';
import { cleanCodexUserText, internalSource, meaningfulMessages, parseMessages, readLifecycle, readSessionMeta } from './codex-rollout.mjs';

export { cleanCodexUserText };

export const CODEX_DIR = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
export const CODEX_DB_PATH = path.join(CODEX_DIR, 'state_5.sqlite');
export const CODEX_INDEX_PATH = path.join(CODEX_DIR, 'session_index.jsonl');
const CODEX_ARCHIVED_DIR = path.join(CODEX_DIR, 'archived_sessions');
const COMPRESSED_ROLLOUT = /\.zst(?:d)?$/i;

function openDb(readOnly = true, timeout = 5000) {
  if (!fs.existsSync(CODEX_DB_PATH)) return null;
  const db = new DatabaseSync(CODEX_DB_PATH, readOnly ? { readOnly: true } : {});
  try { db.exec(`PRAGMA busy_timeout = ${timeout}`); } catch {}
  return db;
}

function readIndexMap(historyId) {
  const map = new Map();
  if (!fs.existsSync(CODEX_INDEX_PATH)) return map;
  try {
    const lines = fs.readFileSync(CODEX_INDEX_PATH, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const o = JSON.parse(line);
        if (o?.id && typeof o.thread_name === 'string') {
          if (historyId === true || o.id === historyId) {
            const history = map.get(o.id)?.history || [];
            history.push({ name: o.thread_name, at: Date.parse(o.updated_at) });
            o.history = history;
          }
          map.set(o.id, o);
        }
      } catch {}
    }
  } catch {}
  return map;
}

function stripWinLongPrefix(p) {
  return String(p || '').replace(/^\\\\\?\\/, '');
}

function resolveRolloutPath(rawPath, sessionId) {
  const clean = stripWinLongPrefix(rawPath);
  if (clean && fs.existsSync(clean)) return clean;
  if (clean && fs.existsSync(clean + '.zst')) return clean + '.zst';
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
  return parseMessages(resolveRolloutPath(filePath, sessionId));
}

// A resumed rollout can have a later created_at_ms than the original UUIDv7.
function originalCreationTime(row) {
  return row.id[14] === '7' ? Number.parseInt(row.id.replaceAll('-', '').slice(0, 12), 16)
    : row.created_at_ms || row.created_at * 1000;
}

function desktopClip(text) {
  return text.length > 60 ? text.slice(0, 59).trimEnd() + '…' : text;
}

function storedPrompt(row, firstInput) {
  const prompt = cleanCodexUserText(row?.first_user_message);
  if (prompt || row?.first_user_message?.trim()) return prompt;
  const input = cleanCodexUserText(firstInput);
  if (input) return input;
  const preview = cleanCodexUserText(row?.preview);
  return /(?:…|\.{3})$/u.test(preview) ? '' : preview;
}

function matchesDesktopPrompt(name, prompt) {
  const plain = prompt.replace(/\s+/gu, ' ').trim();
  if (!plain) return false;
  const matches = text => name === desktopClip(text.trim());
  if (matches(plain)) return true;
  const unescape = text => text.replace(/\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/gu, '$1');
  if (matches(unescape(plain))) return true;
  const labels = plain.replace(/\[([^\]]+)\]\((?:https?|codex)\\?:\/\/(?:[^()]|\([^()]*\))+\)/giu, '$1');
  return labels !== plain && (matches(labels) || matches(unescape(labels)));
}

// Desktop can save a 60-character preview when native title generation times out.
function desktopPromptPreview(row, indexed, record, hint = {}) {
  if (!indexed.history?.length || hasManualLock(record) || record?.lockSource === 'external' || (record?.locked && !record.lastHookAt)) return false;
  if (record?.lastWrittenTitle === indexed.thread_name && (record.llmTitledTurn || record.titles)) return false;
  const created = originalCreationTime(row);
  if (!Number.isFinite(created)) return false;
  const first = indexed.history[0];
  const firstContact = hint.event === 'start' && (!record || record.turnCount === 1 &&
    (record.firstPromptPending || (record.lockSource === 'pending' && !record.lastWrittenTitle)));
  const prompt = storedPrompt(row, firstContact ? hint.prompt : undefined);
  const latest = indexed.history.at(-1);
  const previousWrite = indexed.history.at(-2);
  if (previousWrite && record?.turnCount === 1 && previousWrite.name === record.lastWrittenTitle && latest.name !== previousWrite.name &&
      !record.locked && !record.manualAt && !record.batchId && record.lastWrittenCore === record.coreTitle &&
      previousWrite.at >= created && previousWrite.at >= record.createdAt && previousWrite.at <= record.lastWriteAt &&
      latest.at >= previousWrite.at && latest.at - created <= 120000 && matchesDesktopPrompt(latest.name, prompt)) {
    return desktopTitleSource(CODEX_DIR, row.id, latest.at, { preview: true }) === 'automatic';
  }
  if (record?.llmTitledTurn || record?.titles || !Number.isFinite(first.at) || first.at < created || first.at - created > 120000 ||
      !matchesDesktopPrompt(first.name, prompt)) return false;
  const bodies = new Set([first.name, parseTitlePrefix(first.name).coreTitle]);
  let previous = first;
  for (const entry of indexed.history.slice(1)) {
    if (!Number.isFinite(entry.at) || entry.at < previous.at) return false;
    if (entry.name !== previous.name && entry.name === desktopClip(previous.name)) {
      const body = parseTitlePrefix(entry.name).coreTitle;
      if (!body || !isStatusTitle(entry.name, body) || entry.at - created > 120000) return false;
      bodies.add(body);
    } else if (entry.name !== first.name && ![...bodies].some(body => isStatusTitle(entry.name, body))) return false;
    previous = entry;
  }
  if (indexed.history.length > 1 && !record?.lastWrittenTitle) return false;
  if (record?.lastWrittenTitle && (!bodies.has(record.lastWrittenCore) ||
      !indexed.history.some(entry => entry.name === record.lastWrittenTitle))) return false;
  return manuallyNamed(CODEX_DIR, row.id) === false;
}

function nativeWriteTime(indexed, record, created) {
  const core = record?.lastWrittenCore;
  if (!(record?.locked || record?.nativeTitlePending) || !record.lastHookAt || !core || record.coreTitle !== core ||
      record.lastWrittenTitle !== indexed.thread_name || !indexed.history?.length) return;
  const start = indexed.history.findIndex(entry => entry.name === core && entry.at >= created && entry.at - created <= 120000);
  if (start < 0) return;
  for (let index = start + 1; index < indexed.history.length; index++) {
    const entry = indexed.history[index];
    if (!(entry.at >= indexed.history[index - 1].at) || (entry.name !== core && !isStatusTitle(entry.name, core))) return;
  }
  return indexed.history[start].at;
}

function previousRunningTitle(indexed, record) {
  if (!record?.desktopTurn || record.fullyLocked || !record.lastHookAt || !record.lastWrittenCore ||
      !indexed.history?.length || indexed.thread_name === record.lastWrittenTitle ||
      record.desktopRunningTitles?.includes(indexed.thread_name)) return false;
  const prior = indexed.history.at(-2);
  if (prior?.name !== record.lastWrittenTitle || !(prior.at >= record.lastHookAt && prior.at <= record.lastWriteAt) ||
      !(indexed.history.at(-1).at >= prior.at) || !isStatusTitle(indexed.thread_name, record.lastWrittenCore, 'running')) return false;
  return indexed.history.some(entry => entry.at >= record.lastHookAt && entry.at < prior.at && entry.name === indexed.thread_name) &&
    manuallyNamed(CODEX_DIR, indexed.id) === false;
}

function completedTurn(row, hint) {
  try {
    const file = resolveRolloutPath(row.rollout_path || hint.transcriptPath, row.id);
    const latest = readLifecycle(file);
    return latest?.event === 'stop' && latest.completed && (!hint.expectedTurnId || hint.expectedTurnId === latest.turnId);
  } catch {
    return false;
  }
}

function manualMarkerUnavailable(row, transcriptPath) {
  return row?.originator === 'Codex Desktop' || fs.existsSync(path.join(CODEX_DIR, '.codex-global-state.sqlite')) ||
    Boolean(row?.id && isDesktopThread(row.id, row.rollout_path || transcriptPath));
}

function titleInfo(row, indexed, hint) {
  const indexedName = indexed?.thread_name;
  const name = row?.name || indexedName;
  const rawTitle = name || row?.title || row?.first_user_message || '';
  const promptFallback = Boolean(rawTitle && rawTitle.trim() === row?.first_user_message?.trim());
  const needsSync = Boolean(name && (indexedName !== name || (row && !row.name)));
  const titleSource = !rawTitle || (!name && promptFallback) ? 'automatic' : promptFallback ? 'prompt' : 'unknown';
  const info = { rawTitle, titleSource, promptFallback, needsSync, ...(row?.archived ? { archived: true } : {}) };
  if (hint?.automaticRetry && !row) return { ...info, offline: true };
  if (hint?.automaticRetry && !completedTurn(row, hint)) return { ...info, retryBlocked: true };
  if (!(hint?.event || hint?.verifyDesktop || hint?.full || hint?.automaticRetry) || !name || !row?.id || row.archived) return info;
  const record = hint.records ? hint.records['codex:' + row.id] : getSessionRecord('codex', row.id);
  if (hint.automaticRetry || record?.locked || !record?.manualAt || record.lastWrittenTitle !== name) {
    const manual = manuallyNamed(CODEX_DIR, row.id);
    if (manual) return { ...info, titleSource: 'manual' };
    if (manual === null && manualMarkerUnavailable(row, hint.transcriptPath)) {
      return { ...info, titleSource: 'unknown', retryBlocked: true };
    }
  }
  if (needsSync || row.name !== indexedName) return info;
  const indexedAt = Date.parse(indexed.updated_at);
  if (hint.immediate && previousRunningTitle(indexed, record)) return { ...info, previousRunningTitle: true };
  const transcriptPath = hint.transcriptPath || row.transcriptPath || row.rollout_path;
  const desktop = () => row.originator === 'Codex Desktop' || isDesktopThread(row.id, transcriptPath);
  if (desktopPromptPreview(row, indexed, record, hint) && desktop()) {
    return { ...info, titleSource: 'automatic', promptFallback: true, desktopPreview: true, previewAt: indexedAt };
  }
  if (promptFallback && record?.lastWrittenTitle && record.lastWrittenTitle !== name && desktop()) info.titleSource = 'unknown';
  const createdAt = originalCreationTime(row);
  if (!Number.isFinite(indexedAt - createdAt) || indexedAt < createdAt || hasManualLock(record)) return info;
  const generatedAt = record?.lastWrittenTitle === name ? nativeWriteTime(indexed, record, createdAt) : indexedAt;
  if (!Number.isFinite(generatedAt) || generatedAt - createdAt > 120000 || !desktop()) return info;
  const source = desktopTitleSource(CODEX_DIR, row.id, generatedAt);
  if (source === 'manual') return { ...info, titleSource: 'manual' };
  if (source === 'automatic') return { ...info, titleSource: 'automatic', nativeTitle: true, indexedAt };
  return info;
}

function internalThread(row, transcriptPath) {
  if (internalSource(row)) return true;
  if (row?.source && row?.agent_path !== undefined && row?.thread_source !== undefined) return false;
  return internalSource(readSessionMeta(transcriptPath));
}

export function isInternalThread(sessionId, transcriptPath) {
  return readTitle(sessionId, { transcriptPath, immediate: true }).internal;
}

export function isDesktopThread(sessionId, transcriptPath) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sessionId)) return false;
  if (process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE === 'Codex Desktop' && process.env.CODEX_THREAD_ID === sessionId) return true;
  if (!transcriptPath) return false;
  let descriptor;
  try {
    const file = resolveRolloutPath(transcriptPath, sessionId);
    const compressed = COMPRESSED_ROLLOUT.test(file);
    descriptor = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(compressed ? 512 * 1024 : 2048);
    const length = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    let head = buffer.subarray(0, length);
    if (compressed) {
      const end = head.indexOf(head.subarray(0, 4), 4);
      head = zlib.zstdDecompressSync(end < 0 ? head : head.subarray(0, end), { maxOutputLength: 8 * 1024 * 1024 });
    }
    const meta = head.toString('utf8', 0, 2048).split('\n', 1)[0];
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
    const info = titleInfo(row, readIndexMap(sessionId).get(sessionId), hint);
    return { ...info, cwd: stripWinLongPrefix(row?.cwd), createdAt: row?.created_at_ms || row?.created_at * 1000 || 0,
      ...(hint.history && row?.first_user_message ? { promptTitle: row.first_user_message.trim() } : {}),
      internal: internalThread(row, hint.transcriptPath || stripWinLongPrefix(row?.rollout_path)) };
  } finally {
    db?.close();
  }
}

function recentThreads({ limit, id, includeInternal = false, since = 0, lifecycle = false }) {
  const db = openDb(true);
  if (!db) return [];
  try {
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(column => column.name));
    const fields = ['id', 'rollout_path', 'cwd', 'title', 'name', 'first_user_message', 'preview', 'source', 'thread_source', 'created_at_ms', 'created_at',
      'originator', 'agent_role', 'agent_nickname', 'agent_path', 'attached_thread_parent_id', 'parent_thread_id', 'has_user_event'];
    const stamp = columns.has('updated_at') ? 'updated_at * 1000' : '0';
    const updated = columns.has('updated_at_ms') ? `COALESCE(updated_at_ms, ${stamp})` : stamp;
    const filters = [];
    const args = [];
    if (columns.has('archived')) filters.push('COALESCE(archived, 0) = 0');
    if (id) { filters.push('id = ?'); args.push(id); }
    if (since && updated !== '0') { filters.push(`${updated} >= ?`); args.push(Math.floor(since / 1000) * 1000); }
    const query = `SELECT ${fields.filter(field => columns.has(field)).join(', ')}, ${updated} AS updatedMs FROM threads
      ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''} ORDER BY updatedMs DESC`;
    const rows = [];
    db.activeStatement = db.prepare(query);
    const results = db.activeStatement.iterate?.(...args) ?? db.activeStatement.all(...args);
    for (const row of results) {
      if (!lifecycle && !id && row.has_user_event === 0 && !row.name && !row.title && !row.first_user_message) continue;
      row.transcriptPath = resolveRolloutPath(row.rollout_path, row.id);
      row.internal = internalThread(row, row.transcriptPath);
      if (!includeInternal && row.internal) continue;
      rows.push(row);
      if (limit > 0 && rows.length >= limit) break;
    }
    return rows;
  } finally {
    db.close();
  }
}

export async function listSessions({ limit = 30, id, sessionId, includeInternal = false, records } = {}) {
  const indexMap = readIndexMap(true);
  return recentThreads({ limit, id: id || sessionId, includeInternal }).map(row => {
    const { rawTitle, ...info } = titleInfo(row, indexMap.get(row.id), { verifyDesktop: true, records });
    return {
      agent: 'codex', id: row.id, title: rawTitle, ...info, ...parseTitlePrefix(rawTitle),
      cwd: stripWinLongPrefix(row.cwd), updatedAt: Number(row.updatedMs) || 0,
      transcriptPath: row.transcriptPath, internal: row.internal,
    };
  });
}

export function listLifecycle({ limit = 80, since = 0, records } = {}) {
  const rows = recentThreads({ limit, since, lifecycle: true });
  const indexMap = readIndexMap(Boolean(records));
  const result = [];
  for (const row of rows) {
    if (!row.transcriptPath) continue;
    try {
      const recent = readLifecycle(row.transcriptPath, since);
      if (!recent) continue;
      const verifyDesktop = Boolean(records?.['codex:' + row.id]?.locked);
      const title = titleInfo(row, indexMap.get(row.id), { verifyDesktop, records });
      if (!recent.prompt && recent.firstStartedAt === recent.at) recent.prompt = storedPrompt(row).slice(0, 500);
      result.push({ sessionId: row.id, ...recent, ...title, internal: row.internal,
        transcriptPath: row.transcriptPath, cwd: stripWinLongPrefix(row.cwd) });
    } catch {}
  }
  return result.sort((first, second) => second.at - first.at);
}

export async function readContext(sessionId, hint = {}) {
  const db = openDb(true);
  let row = null;
  if (db) {
    try {
      row = db.prepare('SELECT * FROM threads WHERE id = ?').get(sessionId);
    } finally {
      db.close();
    }
  }
  const indexMap = readIndexMap(sessionId);
  const rolloutPath = (hint.automaticRetry && row?.rollout_path) || hint.transcriptPath || row?.rollout_path || '';
  const { userMessages, lastAssistant } = parseRollout(rolloutPath, sessionId);
  const first = storedPrompt(row);
  if (first && (row?.first_user_message || !userMessages.length) && !userMessages.includes(first)) userMessages.unshift(first);
  const prompt = cleanCodexUserText(hint.prompt);
  if (prompt && userMessages.at(-1) !== prompt) userMessages.push(prompt);
  return {
    sessionId,
    ...titleInfo(row, indexMap.get(sessionId), hint),
    internal: internalThread(row, rolloutPath),
    userMessages: meaningfulMessages(userMessages),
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
    const row = db?.prepare('SELECT * FROM threads WHERE id = ?').get(sessionId);
    const indexed = readIndexMap(sessionId).get(sessionId);
    const indexedName = indexed?.thread_name;
    const verifyDesktop = hint.automaticRetry || hint.expectedNativeAt != null || hint.expectedPreviewAt != null;
    const live = titleInfo(row, indexed, verifyDesktop ? { ...hint, verifyDesktop } : undefined);
    const { rawTitle, indexedAt, previewAt } = live;
    const conflict = row?.name && indexedName && row.name !== indexedName &&
      indexedName !== getSessionRecord('codex', sessionId)?.lastWrittenTitle;
    const changedNative = hint.expectedNativeAt != null && indexedAt !== hint.expectedNativeAt;
    const changedPreview = hint.expectedPreviewAt != null && previewAt !== hint.expectedPreviewAt;
    const unavailable = hint.automaticRetry && (live.offline || live.archived || live.needsSync || live.retryBlocked ||
      live.titleSource === 'manual' || internalThread(row, row?.rollout_path || hint.transcriptPath));
    const manual = hint.guardManual && manuallyNamed(CODEX_DIR, sessionId);
    if (manual === null && (hint.expectedPreviewAt != null || hint.expectedNativeAt != null || manualMarkerUnavailable(row, hint.transcriptPath))) {
      return { ok: false, error: '无法核实 Codex 手动命名标记，已保留原名' };
    }
    if ((hint.lifecycle && live.archived) || unavailable || manual ||
        (hint.expectedTitle !== undefined && (rawTitle !== hint.expectedTitle || conflict || changedNative || changedPreview))) {
      return { ok: false, titleChanged: true, error: 'Title changed before write' };
    }
    if (row && Object.hasOwn(row, 'name')) {
      if (hint.lifecycle && row.name !== newTitle && Object.hasOwn(row, 'updated_at_ms') && Object.hasOwn(row, 'updated_at')) {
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
