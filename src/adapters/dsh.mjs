import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DSH_TITLE_BYTES, getSessionRecord } from '../config.mjs';
import { buildConversationArc } from '../llm.mjs';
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

export function isDshInternal(header) {
  return header?.origin === 'subagent' || header?.delegationDepth > 0;
}

let persistence;

function dshPersistence() {
  if (persistence) return persistence;
  const nodeDir = path.dirname(process.execPath);
  const roots = process.platform === 'win32'
    ? [process.env.APPDATA && path.join(process.env.APPDATA, 'npm'), nodeDir]
    : [path.resolve(nodeDir, '../lib'), '/usr/local/lib', '/usr/lib'];
  for (const root of roots.filter(Boolean)) {
    const manifest = path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
    if (!fs.existsSync(manifest)) continue;
    const requireDsh = createRequire(manifest);
    const { Context } = requireDsh('@deepseek-ai/cordis');
    const { JsonlSessionPersistence } = requireDsh('@deepseek-ai/dsh-session-persistence-jsonl');
    persistence = new JsonlSessionPersistence(new Context(), { root: DSH_SESSIONS_DIR });
    return persistence;
  }
  throw new Error('未找到本机 DSH CLI 的存储接口，已保留原名。请通过 DSH 插件更新或安装兼容的 DSH CLI。');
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
  let header;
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
      header = o;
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
      lastTurnReason = '';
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
    header,
    internal: isDshInternal(header),
    runState: lastTurnEvent === 'turn/start' ? 'RUN_STATE_RUNNING' : undefined,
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
    internal: parsed.internal,
    runState: parsed.runState,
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

export async function listSessions({ limit = 30, activityIds, includeInternal = false } = {}) {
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
  for (const item of files) {
    try {
      let entry = cachedListRow(item);
      let activity;
      if (!entry || activityIds?.has(entry.row.id)) {
        const parsed = parseDshSessionFile(item.fp, { activityIds });
        entry = rememberListRow(item, parsed);
        activity = parsed.activity;
      }
      if (!entry.row.title || (!includeInternal && entry.row.internal)) continue;
      const row = { ...entry.row, updatedAt: item.mtimeMs };
      if (activity) row.activity = activity;
      out.push(row);
      if (limit > 0 && out.length >= limit) break;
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
  if (parsed.header?.id && parsed.sessionId !== sessionId) throw new Error('DSH 会话与记录不匹配');
  const userMessages = [...parsed.userMessages];
  if (hint.prompt && (!userMessages.length || userMessages[userMessages.length - 1] !== hint.prompt)) {
    userMessages.push(hint.prompt);
  }
  return {
    sessionId: parsed.sessionId,
    internal: parsed.internal,
    runState: parsed.runState,
    dshSeq: parsed.maxSeq,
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

async function appendStoredTitle(parsed, event, hint) {
  const store = dshPersistence();
  const options = { signal: AbortSignal.timeout(10000) };
  const { sessionId, transcriptPath } = parsed;
  const meta = await store.stat(sessionId, options);
  const changed = { ok: false, titleChanged: true, error: 'DSH 会话已变化，已保留原名' };
  if (meta?.formatStatus !== 'current' || meta.location?.kind !== 'jsonl' ||
      path.resolve(meta.location.path) !== path.resolve(transcriptPath)) return changed;
  const handle = await store.open(sessionId, 'write', options);
  try {
    const { events } = await handle.read(0, undefined, options);
    const title = events.findLast(entry => entry.type === 'session/title')?.data?.title;
    if (handle.header.id !== sessionId || isDshInternal(handle.header) || events.length !== event.seq ||
        (title && title !== parsed.rawTitle) || (hint.eventId !== undefined &&
          (getSessionRecord('dsh', sessionId)?.eventId ?? null) !== hint.eventId)) return changed;
    if (hint.source === 'llm' && !hint.manual && !hint.restore) {
      const messages = events.filter(entry => entry.type === 'user/message' && entry.data?.source?.kind === 'user' &&
        extractDshBlocks(entry.data.content ?? entry.data.message?.content));
      if (!messages.length) return changed;
      const arc = buildConversationArc(parsed.userMessages);
      if (arc.totalTurns !== messages.length) return changed;
      event.data.source = { kind: 'provider', provider: 'agent-title-sync' };
      event.data.messageSeqs = [messages[0].seq, ...arc.middle.map(entry => messages[entry.turn - 1].seq)];
      if (arc.latest) event.data.messageSeqs.push(messages.at(-1).seq);
    }
    await handle.append([event], options);
    await handle.flush();
    const [saved] = (await handle.read(event.seq, 1)).events;
    if (saved?.type !== 'session/title' || saved.data?.title !== event.data.title) throw new Error('DSH 标题写入后校验失败');
  } finally {
    await handle.close();
  }
  return { ok: true, transcriptPath };
}

export async function writeTitle(sessionId, newTitle, hint = {}) {
  if (!hint.manual && !hint.restore && Buffer.byteLength(newTitle) > DSH_TITLE_BYTES) {
    return { ok: false, error: `DSH 自动标题及进度标记超过 ${DSH_TITLE_BYTES} 字节限制` };
  }
  const fp = findDshSessionFile(sessionId, hint.transcriptPath);
  if (!fp) return { ok: false, error: `DSH session file not found for ${sessionId}` };
  try {
    const parsed = parseDshSessionFile(fp);
    if (parsed.header?.id !== sessionId || parsed.internal || (!hint.manual && !hint.restore && parsed.runState === 'RUN_STATE_RUNNING')) {
      return { ok: false, titleChanged: true, error: 'DSH 会话不匹配、属于子任务或仍在运行，已跳过' };
    }
    if ((hint.expectedTitle !== undefined && parsed.rawTitle !== hint.expectedTitle) ||
        (hint.dshSeq !== undefined && hint.dshSeq !== parsed.maxSeq)) {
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
    listCache.delete(fp);
    if (parsed.header.version !== undefined) return await appendStoredTitle(parsed, evt, hint);
    const compressed = zlib.zstdCompressSync(Buffer.from(JSON.stringify(evt) + '\n', 'utf8'));
    fs.appendFileSync(fp, compressed);
    return { ok: true, transcriptPath: fp };
  } catch (err) {
    if (err.name === 'SessionAlreadyOwnedError') {
      return { ok: false, titleChanged: true, error: 'DSH 正在使用此会话，请在客户端关闭该会话后重试' };
    }
    return { ok: false, error: String(err.message || err) };
  }
}
