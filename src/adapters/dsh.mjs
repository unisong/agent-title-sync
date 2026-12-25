import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DSH_TITLE_BYTES } from '../config.mjs';
import { toolPhase } from '../progress.mjs';
import { parseTitlePrefix } from '../title-utils.mjs';

export const DSH_DIR = path.join(os.homedir(), '.dsh');
export const DSH_SESSIONS_DIR = path.join(DSH_DIR, 'sessions');

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export function decompressZstdFrames(buf) {
  const offsets = [];
  let idx = buf.indexOf(ZSTD_MAGIC, 0);
  while (idx !== -1) {
    offsets.push(idx);
    idx = buf.indexOf(ZSTD_MAGIC, idx + 4);
  }
  if (offsets.length === 0) {
    return buf.toString('utf8');
  }
  const chunks = [];
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i];
    let decompressed = null;
    for (let lookahead = 1; lookahead <= 3 && i + lookahead <= offsets.length; lookahead++) {
      const end = i + lookahead < offsets.length ? offsets[i + lookahead] : buf.length;
      try {
        decompressed = zlib.zstdDecompressSync(buf.subarray(start, end));
        i += lookahead - 1;
        break;
      } catch {
        // magic bytes occurred inside frame payload; merge next segment
      }
    }
    if (decompressed) chunks.push(decompressed);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function findDshSessionFile(sessionId, hintPath = '') {
  if (hintPath && fs.existsSync(hintPath)) return hintPath;
  if (!sessionId || !fs.existsSync(DSH_SESSIONS_DIR)) return '';
  for (const ws of fs.readdirSync(DSH_SESSIONS_DIR, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue;
    const candidate = path.join(DSH_SESSIONS_DIR, ws.name, sessionId, 'session.v4.jsonl.zstd');
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

function extractDshBlocks(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

export function dshTitleSource(snapshot) {
  if (!snapshot?.title) return 'automatic';
  const kind = snapshot.source?.kind;
  if (kind === 'user') return 'manual';
  return kind === 'provider' || kind === 'fallback' ? 'automatic' : 'unknown';
}

const activitySteps = new Map([
  ['user/message', '收到任务'], ['assistant/message', '模型输出'], ['assistant/attempt', '模型请求'],
  ['step/start', '开始执行步骤'], ['step/end', '步骤结束'], ['tool/call', '调用工具'], ['tool/result', '工具返回结果'],
  ['todo/write', '更新任务清单'], ['approval/asked', '请求授权'], ['approval/decided', '收到授权决定'],
  ['job/registered', '启动后台作业'], ['job/settled', '后台作业结束'], ['llm/retry', '等待重试'],
  ['llm/retry-started', '重试模型请求'], ['compaction/start', '压缩上下文'], ['compaction/end', '上下文压缩结束'],
]);

export function dshActivity(events) {
  const start = events.findLastIndex(event => event?.type === 'turn/start' || event?.type === 'turn/end');
  if (start < 0) return;
  const current = events[start];
  const at = current.time;
  if (!Number.isFinite(at) || at <= 0) return;
  const progress = { phase: '', step: '开始本轮任务', inFlight: false, activityAt: at };
  if (current.type === 'turn/end') {
    const reason = current.data?.reason?.kind;
    const interrupted = ['aborted', 'cancelled', 'interrupted'].includes(reason);
    if (!interrupted && !['completed', 'blocked', 'error', 'max-tokens', 'failed'].includes(reason)) return;
    const event = reason === 'completed' ? 'stop' : 'error';
    progress.step = interrupted ? '本轮中断' : event === 'stop' ? '本轮结束' : '本轮失败';
    return { event, at, ...(interrupted ? { interrupted } : {}), progress };
  }
  const calls = new Map();
  const approvals = new Set();
  const jobs = new Set();
  for (let index = start + 1; index < events.length; index++) {
    const { type, data, time } = events[index] || {};
    if (!data || !activitySteps.has(type) || !Number.isFinite(time) || time < at) continue;
    if (data.turn != null && current.data?.turn != null && data.turn !== current.data.turn) continue;
    progress.activityAt = Math.max(progress.activityAt, time);
    progress.step = activitySteps.get(type);
    if (type === 'tool/call') {
      if (data.callId) calls.set(data.callId, data.name);
      let args = data.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { args = null; }
      }
      progress.phase = toolPhase(data.name, args?.command) || progress.phase;
    } else if (type === 'tool/result') {
      calls.delete(data.message?.toolCallId ?? data.callId);
    } else if (type === 'approval/asked' && data.id) approvals.add(data.id);
    else if (type === 'approval/decided') approvals.delete(data.id);
    else if (type === 'job/registered' && data.jobId) jobs.add(data.jobId);
    else if (type === 'job/settled') jobs.delete(data.jobId);
    else if (type === 'todo/write') {
      const todos = data.todos;
      if (Array.isArray(todos) && todos.length && todos.every(todo => ['completed', 'pending', 'in_progress'].includes(todo?.status))) {
        progress.completed = todos.filter(todo => todo.status === 'completed').length;
        progress.total = todos.length;
      } else {
        delete progress.completed;
        delete progress.total;
      }
    }
  }
  progress.inFlight = calls.size > 0 || jobs.size > 0;
  if (approvals.size) progress.waiting = 'permission';
  else if ([...calls.values()].includes('ask_user_question')) progress.waiting = 'waiting';
  return { event: 'start', at, progress };
}

export function parseDshSessionFile(filePath, { activityIds } = {}) {
  const raw = fs.readFileSync(filePath);
  const text = decompressZstdFrames(raw);
  const lines = text.split('\n').filter(Boolean);
  let sessionId = path.basename(path.dirname(filePath));
  let cwd = '';
  let latestTitle;
  let maxSeq = -1;
  let lastTurnEvent = '';
  let lastTurnReason = '';
  const userMessages = [];
  let lastAssistant = '';
  const currentEvents = [];

  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o) continue;
    if (typeof o.seq === 'number' && o.seq > maxSeq) maxSeq = o.seq;
    if (o.type === 'session') {
      if (o.id) sessionId = o.id;
      if (o.cwd) cwd = o.cwd;
    } else if (o.type === 'session/title' && o.data?.title) {
      latestTitle = o.data;
    } else if (o.type === 'user/message' && o.data?.source?.kind === 'user') {
      const txt = extractDshBlocks(o.data.content ?? o.data.message?.content);
      if (txt) userMessages.push(txt);
    } else if (o.type === 'assistant/message' && o.data) {
      const txt = extractDshBlocks(o.data.message?.content ?? o.data.content);
      if (txt) lastAssistant = txt;
    } else if (o.type === 'turn/start') {
      lastTurnEvent = 'turn/start';
    } else if (o.type === 'turn/end') {
      lastTurnEvent = 'turn/end';
      lastTurnReason = o.data?.reason?.kind || 'completed';
    }
    if (activityIds?.has(sessionId)) {
      if (o.type === 'turn/start' || o.type === 'turn/end') currentEvents.length = 0;
      if (o.type === 'turn/start' || o.type === 'turn/end' || activitySteps.has(o.type)) currentEvents.push(o);
    }
  }

  const promptTitle = userMessages[0]?.slice(0, 60) || '';
  const rawTitle = latestTitle?.title || promptTitle;
  return {
    sessionId,
    cwd,
    rawTitle,
    titleSource: dshTitleSource(latestTitle),
    promptFallback: Boolean(rawTitle && (rawTitle === promptTitle || rawTitle === userMessages[0])),
    maxSeq,
    lastTurnEvent,
    lastTurnReason,
    userMessages,
    lastAssistant,
    ...(currentEvents.length ? { activity: dshActivity(currentEvents) } : {}),
    transcriptPath: filePath,
  };
}

export function readActivity(sessionId, { transcriptPath } = {}) {
  try {
    const file = findDshSessionFile(sessionId, transcriptPath);
    if (!file) return;
    const parsed = parseDshSessionFile(file, { activityIds: new Set([sessionId]) });
    if (parsed.sessionId === sessionId) return parsed.activity;
  } catch {}
}

const LIST_CACHE_MAX = 512;
const listCache = new Map();

function buildListRow(parsed) {
  const { status, coreTitle } = parseTitlePrefix(parsed.rawTitle);
  return {
    agent: 'dsh',
    id: parsed.sessionId,
    title: parsed.rawTitle,
    titleSource: parsed.titleSource,
    promptFallback: parsed.promptFallback,
    coreTitle,
    status,
    cwd: parsed.cwd,
    transcriptPath: parsed.transcriptPath,
  };
}

function cachedListRow(item) {
  const hit = listCache.get(item.fp);
  if (!hit || hit.size !== item.size || hit.mtimeMs !== item.mtimeMs || hit.ctimeMs !== item.ctimeMs) return null;
  listCache.delete(item.fp);
  listCache.set(item.fp, hit);
  return hit;
}

function rememberListRow(item, parsed) {
  const entry = { ...item, row: buildListRow(parsed) };
  listCache.delete(item.fp);
  listCache.set(item.fp, entry);
  while (listCache.size > LIST_CACHE_MAX) listCache.delete(listCache.keys().next().value);
  return entry;
}

export async function listSessions({ limit = 30, activityIds } = {}) {
  if (!fs.existsSync(DSH_SESSIONS_DIR)) return [];
  const files = [];
  for (const ws of fs.readdirSync(DSH_SESSIONS_DIR, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue;
    const wsDir = path.join(DSH_SESSIONS_DIR, ws.name);
    let sdirs;
    try { sdirs = fs.readdirSync(wsDir, { withFileTypes: true }); } catch { continue; }
    for (const sd of sdirs) {
      if (!sd.isDirectory()) continue;
      const fp = path.join(wsDir, sd.name, 'session.v4.jsonl.zstd');
      try {
        const st = fs.statSync(fp);
        if (st.size < 450) continue; // skip empty seed-only sessions
        files.push({ fp, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size });
      } catch {}
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out = [];
  for (const item of files.slice(0, limit)) {
    try {
      let entry = cachedListRow(item);
      let activity;
      if (!entry || activityIds?.has(entry.row.id)) {
        const parsed = parseDshSessionFile(item.fp, { activityIds });
        entry = rememberListRow(item, parsed);
        activity = parsed.activity;
      }
      if (!entry.row.title) continue;
      const row = { ...entry.row, updatedAt: item.mtimeMs };
      if (activity) row.activity = activity;
      out.push(row);
    } catch {}
  }
  return out;
}

export async function readContext(sessionId, hint = {}) {
  const fp = findDshSessionFile(sessionId, hint.transcriptPath);
  if (!fp) {
    return {
      sessionId,
      rawTitle: hint.currentTitle || '',
      userMessages: hint.prompt ? [hint.prompt] : [],
      assistantMessage: '',
      cwd: hint.cwd || '',
    };
  }
  const parsed = parseDshSessionFile(fp);
  const userMessages = [...parsed.userMessages];
  if (hint.prompt && (!userMessages.length || userMessages[userMessages.length - 1] !== hint.prompt)) {
    userMessages.push(hint.prompt);
  }
  return {
    sessionId: parsed.sessionId,
    rawTitle: parsed.rawTitle,
    titleSource: parsed.titleSource,
    promptFallback: parsed.promptFallback,
    userMessages,
    assistantMessage: parsed.lastAssistant,
    turnError: Boolean(parsed.lastTurnEvent === 'turn/end' && /error|abort|cancel|fail|max/i.test(parsed.lastTurnReason || '')),
    cwd: parsed.cwd || hint.cwd || '',
    transcriptPath: fp,
  };
}

export async function writeTitle(sessionId, newTitle, hint = {}) {
  if (!hint.manual && !hint.restore && Buffer.byteLength(newTitle) > DSH_TITLE_BYTES) {
    return { ok: false, error: `DSH 自动标题及进度标记超过 ${DSH_TITLE_BYTES} 字节限制` };
  }
  const fp = findDshSessionFile(sessionId, hint.transcriptPath);
  if (!fp) return { ok: false, error: `DSH session file not found for ${sessionId}` };
  try {
    const parsed = parseDshSessionFile(fp);
    if (hint.expectedTitle !== undefined && parsed.rawTitle !== hint.expectedTitle) {
      return { ok: false, titleChanged: true, error: 'Title changed before write' };
    }
    const evt = {
      type: 'session/title',
      seq: parsed.maxSeq + 1,
      time: Date.now(),
      data: {
        title: newTitle,
        messageSeqs: [],
        source: { kind: 'user' },
      },
    };
    const compressed = zlib.zstdCompressSync(Buffer.from(JSON.stringify(evt) + '\n', 'utf8'));
    fs.appendFileSync(fp, compressed);
    listCache.delete(fp);
    return { ok: true, transcriptPath: fp };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}
