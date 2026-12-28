import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAgyEndpoint, loadState, saveAgyEndpoint } from '../config.mjs';
import { parseTitlePrefix, extractFallbackCoreTitle } from '../title-utils.mjs';

export const AGY_BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const AGY_DAEMON_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function* endpointCandidates() {
  const preferred = loadAgyEndpoint();
  if (preferred) yield preferred;
  const files = [];
  try {
    for (const entry of fs.readdirSync(AGY_DAEMON_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || !/^hub_\d{1,5}\.json$/.test(entry.name)) continue;
      const file = path.join(AGY_DAEMON_DIR, entry.name);
      try {
        const stat = fs.statSync(file);
        if (stat.size <= 4096) files.push({ file, mtime: stat.mtimeMs });
      } catch {}
    }
  } catch { return; }
  files.sort((first, second) => second.mtime - first.mtime);
  let remaining = 3;
  for (const { file } of files) {
    try {
      const { pid, httpPort, csrfToken } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) continue;
      if (path.basename(file) !== `hub_${httpPort}.json` || typeof csrfToken !== 'string' || !csrfToken) continue;
      process.kill(pid, 0);
      const address = `127.0.0.1:${httpPort}`;
      if (preferred?.address?.replace(/^localhost:/, '127.0.0.1:') === address && preferred.csrfToken === csrfToken) continue;
      yield { address, csrfToken, source: 'daemon' };
      if (--remaining === 0) break;
    } catch {}
  }
}

async function requestConversation(ep, method, payload, timeoutMs) {
  const resp = await fetch(`http://${ep.address}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': ep.csrfToken,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    throw Object.assign(new Error(`HTTP ${resp.status}: ${txt.slice(0, 160)}`), { status: resp.status });
  }
  return resp.json();
}

function conversationTitle(conversation) {
  const title = conversation.annotations?.title;
  const createdAt = Date.parse(conversation.metadata?.createTime || '');
  return {
    rawTitle: title || conversation.state?.summary || '',
    titleSource: title ? 'unknown' : 'automatic',
    archived: [true, 1, 'true'].includes(conversation.annotations?.archived),
    ...(Number.isFinite(createdAt) ? { createdAt } : {}),
  };
}

async function callConversationService(method, payload, { expectedTitle, automaticRetry } = {}) {
  const write = method === 'UpdateConversation';
  let failure;
  for (const ep of endpointCandidates()) {
    const timeout = ep.source === 'daemon' ? 5000 : 2500;
    let result;
    try {
      if (write) {
        const found = await requestConversation(ep, 'GetConversation', { conversationId: payload.conversationId }, timeout);
        const conversation = found?.conversation || found;
        if (conversation?.id !== payload.conversationId) throw new Error('Conversation ID mismatch');
        const current = conversationTitle(conversation);
        if (automaticRetry && (current.archived || conversation.state?.runState === 'RUN_STATE_RUNNING')) {
          throw Object.assign(new Error('Antigravity conversation is archived or running'), { titleChanged: true });
        }
        if (expectedTitle !== undefined && current.rawTitle !== expectedTitle) {
          throw Object.assign(new Error('Title changed before write'), { titleChanged: true });
        }
      } else {
        result = await requestConversation(ep, method, payload, payload.pageSize === 1 ? timeout : 15000);
      }
    } catch (err) {
      if (err.titleChanged || (err.status && ![401, 403, 404].includes(err.status))) throw err;
      if (!failure?.status || err.status === 404) failure = err;
      continue;
    }
    if (write) result = await requestConversation(ep, method, payload, 15000);
    if (ep.source === 'daemon') {
      try { saveAgyEndpoint(ep.address, ep.csrfToken); } catch {}
    }
    return { result, address: ep.address, source: ep.source };
  }
  if (failure?.status) throw failure;
  const reason = failure?.cause?.code || failure?.name || 'no_endpoint';
  throw Object.assign(new Error(`Antigravity 本地服务不可用（${reason}），请启动 Antigravity 后重试`), { reason });
}

export function cleanAntigravityPrompt(value) {
  return String(value ?? '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<\/?USER_REQUEST>/gi, '')
    .replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, '')
    .replace(/<\/?(?:image|local_image|attachment)\b[^>]*>/gi, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function parseAgyTranscript(transcriptPath) {
  const userMessages = [];
  let firstInputAt;
  let secondInputAt;
  let lastAssistant = '';
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { userMessages, lastAssistant };
  }
  try {
    const st = fs.statSync(transcriptPath);
    // For files up to 24MB, scan all lines with fast substring pre-filter so middle user turns
    // and final assistant replies are NEVER lost in long tool-heavy conversations.
    let lines;
    if (st.size <= 24 * 1024 * 1024) {
      lines = fs.readFileSync(transcriptPath, 'utf8').split('\n');
    } else {
      const maxBytes = 1024 * 1024;
      const fd = fs.openSync(transcriptPath, 'r');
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
      if (
        !line.includes('USER_INPUT') &&
        !line.includes('PLANNER_RESPONSE') &&
        !line.includes('"user"') &&
        !line.includes('"assistant"') &&
        !line.includes('"model"')
      ) {
        continue;
      }
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const type = String(o.type || '').toUpperCase();
      const role = String(o.role || '').toLowerCase();
      if (type === 'USER_INPUT' || role === 'user') {
        const text =
          (typeof o.content === 'string' && o.content) ||
          (typeof o.text === 'string' && o.text) ||
          (typeof o.userInput === 'string' && o.userInput) ||
          (Array.isArray(o.items) ? o.items.map((x) => x.text || '').join('\n') : '') ||
          (Array.isArray(o.parts) ? o.parts.map((x) => x.text || '').join('\n') : '');
        const cleaned = String(text || '')
          .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
          .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
          .replace(/<\/?USER_REQUEST>/gi, '')
          .trim();
        if (cleaned) {
          if (!userMessages.length && o.source === 'USER_EXPLICIT' && o.step_index === 0) firstInputAt = Date.parse(o.created_at);
          if (userMessages.length === 1) secondInputAt = Date.parse(o.created_at);
          userMessages.push(cleaned);
        }
      } else if (type === 'PLANNER_RESPONSE' || role === 'assistant' || role === 'model') {
        const text =
          (typeof o.response === 'string' && o.response) ||
          (typeof o.text === 'string' && o.text) ||
          (typeof o.content === 'string' && o.content) ||
          (Array.isArray(o.parts) ? o.parts.map((x) => x.text || '').join('\n') : '');
        const cleaned = String(text || '').trim();
        if (cleaned) lastAssistant = cleaned;
      }
    }
  } catch {}
  return { userMessages, lastAssistant, firstInputAt, secondInputAt };
}

export function initialTranscriptPrompt(sessionId, createdAt, observedAt) {
  if (!UUID_RX.test(sessionId)) return '';
  const { firstInputAt, secondInputAt, userMessages } = parseAgyTranscript(resolveCompactTranscriptPath('', sessionId));
  if (Math.abs(firstInputAt - createdAt) <= 2000 && (userMessages.length === 1 || secondInputAt > observedAt)) {
    return cleanAntigravityPrompt(userMessages[0]);
  }
  return '';
}

export async function pingEndpoint() {
  try {
    const { address, source } = await callConversationService('ListConversations', { pageSize: 1 });
    return { ok: true, address, source };
  } catch (err) {
    return { ok: false, reason: err.reason, error: String(err.message || err) };
  }
}

export async function listSessions({ limit = 30 } = {}) {
  try {
    const convs = [];
    let pageToken = '';
    const maxTotal = limit > 0 ? limit : 2000;
    for (let page = 0; page < 30 && convs.length < maxTotal; page++) {
      const reqBody = {
        pageSize: Math.min(100, maxTotal - convs.length),
        includeArchived: false,
      };
      if (pageToken) reqBody.pageToken = pageToken;
      const { result: res } = await callConversationService('ListConversations', reqBody);
      const batch = res?.conversations || [];
      convs.push(...batch);
      pageToken = res?.nextPageToken || '';
      if (!pageToken || batch.length === 0) break;
    }
    return convs.slice(0, maxTotal).map((c) => {
      const { rawTitle: title, titleSource, createdAt } = conversationTitle(c);
      const { status: prefixStatus, coreTitle } = parseTitlePrefix(title);
      const runState = c.state?.runState || '';
      const inferredStatus = runState === 'RUN_STATE_RUNNING' ? 'running' : prefixStatus || '';
      return {
        agent: 'antigravity',
        id: c.id,
        title,
        titleSource,
        createdAt,
        coreTitle,
        status: inferredStatus,
        cwd: '',
        updatedAt: c.state?.updateTime ? Date.parse(c.state.updateTime) : Date.now(),
        summary: c.state?.summary || '',
        runState,
        transcriptPath: path.join(AGY_BRAIN_DIR, c.id, '.system_generated', 'logs', 'transcript.jsonl'),
      };
    });
  } catch {
    // Offline fallback: only include real UUID conversations with saved state or readable transcript
    // (excludes non-conversation system directories like tempmediaStorage and empty/orphaned subagent dirs)
    if (!fs.existsSync(AGY_BRAIN_DIR)) return [];
    const state = loadState();
    const sessions = state.sessions || {};
    const dirs = [];
    for (const e of fs.readdirSync(AGY_BRAIN_DIR, { withFileTypes: true })) {
      if (!e.isDirectory() || !UUID_RX.test(e.name)) continue;
      const dp = path.join(AGY_BRAIN_DIR, e.name);
      const tp = path.join(dp, '.system_generated', 'logs', 'transcript.jsonl');
      const rec = sessions[`antigravity:${e.name}`];
      const hasTranscript = fs.existsSync(tp);
      if (!rec && !hasTranscript) continue;
      try {
        const tMtime = hasTranscript ? fs.statSync(tp).mtimeMs : 0;
        const dMtime = fs.statSync(dp).mtimeMs;
        const updatedAt = Math.max(tMtime, Number(rec?.updatedAt || 0), dMtime);
        dirs.push({ id: e.name, updatedAt, dp, tp, rec, hasTranscript });
      } catch {}
    }
    dirs.sort((a, b) => b.updatedAt - a.updatedAt);
    const out = [];
    const maxItems = limit > 0 ? limit : 2000;
    for (const d of dirs) {
      if (out.length >= maxItems) break;
      let cachedTitle = d.rec?.lastWrittenTitle || d.rec?.coreTitle || '';
      if (!cachedTitle && d.hasTranscript) {
        // Read first user prompt from head of transcript to avoid showing raw hex IDs
        const firstPrompt = readFirstUserPromptFast(d.tp);
        if (!firstPrompt) continue; // skip subagent/internal brain dirs with no real user prompt
        cachedTitle = extractFallbackCoreTitle(firstPrompt, 22);
      }
      if (!cachedTitle) continue;
      const { status: prefixStatus, coreTitle } = parseTitlePrefix(cachedTitle);
      out.push({
        agent: 'antigravity',
        id: d.id,
        title: cachedTitle,
        coreTitle: coreTitle || d.rec?.coreTitle || cachedTitle,
        status: prefixStatus || d.rec?.status || '',
        cwd: d.rec?.cwd || '',
        updatedAt: d.updatedAt,
        offline: true,
        transcriptPath: d.tp,
      });
    }
    return out;
  }
}

function readFirstUserPromptFast(transcriptPath) {
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const lines = buf.subarray(0, n).toString('utf8').split('\n');
      for (const line of lines) {
        if (!line || (!line.includes('USER_INPUT') && !line.includes('"user"'))) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        const type = String(o.type || '').toUpperCase();
        const role = String(o.role || '').toLowerCase();
        if (type === 'USER_INPUT' || role === 'user') {
          const text =
            (typeof o.content === 'string' && o.content) ||
            (typeof o.text === 'string' && o.text) ||
            (typeof o.userInput === 'string' && o.userInput) ||
            (Array.isArray(o.items) ? o.items.map((x) => x.text || '').join('\n') : '') ||
            (Array.isArray(o.parts) ? o.parts.map((x) => x.text || '').join('\n') : '');
          const cleaned = String(text || '')
            .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
            .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
            .replace(/<\/?USER_REQUEST>/gi, '')
            .trim();
          if (cleaned) return cleaned;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  return '';
}

function resolveCompactTranscriptPath(hintPath, sessionId) {
  const defaultCompact = path.join(AGY_BRAIN_DIR, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  if (hintPath && hintPath.endsWith('transcript_full.jsonl')) {
    const siblingCompact = path.join(path.dirname(hintPath), 'transcript.jsonl');
    if (fs.existsSync(siblingCompact)) return siblingCompact;
  }
  if (hintPath && fs.existsSync(hintPath)) return hintPath;
  return defaultCompact;
}

export async function readTitle(sessionId) {
  const { result } = await callConversationService('GetConversation', { conversationId: sessionId });
  const conversation = result?.conversation || result;
  if (conversation?.id !== sessionId) throw new Error('Conversation ID mismatch');
  return {
    ...conversationTitle(conversation),
    summary: conversation.state?.summary || '',
    runState: conversation.state?.runState,
  };
}

export async function readContext(sessionId, hint = {}) {
  const { rawTitle, titleSource, summary, offline, runState, createdAt, archived } = await readTitle(sessionId).catch(() => ({
    rawTitle: '', titleSource: 'unknown', offline: true, archived: false,
  }));

  const tPath = resolveCompactTranscriptPath(hint.transcriptPath, sessionId);
  const { userMessages, lastAssistant, firstInputAt } = parseAgyTranscript(tPath);
  if (!hint.transcriptOnly) {
    if (!userMessages.length && summary) userMessages.push(summary);
    if (hint.prompt && cleanAntigravityPrompt(userMessages.at(-1)) !== cleanAntigravityPrompt(hint.prompt)) {
      userMessages.push(hint.prompt);
    }
  }
  return {
    sessionId,
    rawTitle,
    titleSource,
    offline,
    runState,
    archived,
    createdAt,
    firstInputAt,
    summary,
    userMessages,
    assistantMessage: lastAssistant,
    cwd: hint.cwd || '',
    transcriptPath: tPath,
  };
}

export async function writeTitle(sessionId, newTitle, hint = {}) {
  if (!sessionId) return { ok: false, error: 'Missing Antigravity conversationId' };
  try {
    await callConversationService('UpdateConversation', {
      conversationId: sessionId,
      annotations: { title: newTitle },
    }, hint);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err), titleChanged: err.titleChanged };
  }
}
