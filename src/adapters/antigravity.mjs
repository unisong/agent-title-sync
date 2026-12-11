import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAgyEndpoint } from '../config.mjs';
import { parseTitlePrefix } from '../title-utils.mjs';

export const AGY_BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

async function callConversationService(method, payload, endpointOverride = null) {
  const ep = endpointOverride || loadAgyEndpoint();
  if (!ep?.address || !ep?.csrfToken) {
    throw new Error('Antigravity Language Server 地址未缓存（请先在 Antigravity 内触发一次对话或调用）');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(`http://${ep.address}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': ep.csrfToken,
      },
      body: JSON.stringify(payload || {}),
      signal: controller.signal,
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`HTTP ${resp.status}: ${txt.slice(0, 160)}`);
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

function parseAgyTranscript(transcriptPath) {
  const userMessages = [];
  let lastAssistant = '';
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { userMessages, lastAssistant };
  }
  try {
    const st = fs.statSync(transcriptPath);
    const maxBytes = 400 * 1024;
    let lines;
    if (st.size <= maxBytes * 2) {
      lines = fs.readFileSync(transcriptPath, 'utf8').split('\n').filter(Boolean);
    } else {
      const fd = fs.openSync(transcriptPath, 'r');
      try {
        const h = Buffer.alloc(maxBytes);
        const t = Buffer.alloc(maxBytes);
        fs.readSync(fd, h, 0, maxBytes, 0);
        fs.readSync(fd, t, 0, maxBytes, Math.max(0, st.size - maxBytes));
        lines = [...h.toString('utf8').split('\n').slice(0, -1), ...t.toString('utf8').split('\n').slice(1)].filter(Boolean);
      } finally {
        fs.closeSync(fd);
      }
    }
    for (const line of lines) {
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
        if (cleaned) userMessages.push(cleaned);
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
  return { userMessages, lastAssistant };
}

export async function pingEndpoint() {
  const ep = loadAgyEndpoint();
  if (!ep) return { ok: false, reason: 'no_endpoint' };
  try {
    await callConversationService('ListConversations', { pageSize: 1 }, ep);
    return { ok: true, address: ep.address, source: ep.source };
  } catch (err) {
    return { ok: false, address: ep.address, error: String(err.message || err) };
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
      const res = await callConversationService('ListConversations', reqBody);
      const batch = res?.conversations || [];
      convs.push(...batch);
      pageToken = res?.nextPageToken || '';
      if (!pageToken || batch.length === 0) break;
    }
    return convs.slice(0, maxTotal).map((c) => {
      const title = c.annotations?.title || c.state?.summary || '';
      const { status: prefixStatus, coreTitle } = parseTitlePrefix(title);
      const runState = c.state?.runState || '';
      const inferredStatus = prefixStatus || (runState === 'RUN_STATE_RUNNING' ? 'running' : '');
      return {
        agent: 'antigravity',
        id: c.id,
        title,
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
    // Offline fallback: read local brain dirs
    if (!fs.existsSync(AGY_BRAIN_DIR)) return [];
    const dirs = [];
    for (const e of fs.readdirSync(AGY_BRAIN_DIR, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const dp = path.join(AGY_BRAIN_DIR, e.name);
      try {
        const st = fs.statSync(dp);
        dirs.push({ id: e.name, mtimeMs: st.mtimeMs, dp });
      } catch {}
    }
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return dirs.slice(0, limit).map((d) => ({
      agent: 'antigravity',
      id: d.id,
      title: `(离线缓存) ${d.id.slice(0, 8)}`,
      coreTitle: d.id.slice(0, 8),
      status: '',
      cwd: '',
      updatedAt: d.mtimeMs,
      offline: true,
      transcriptPath: path.join(d.dp, '.system_generated', 'logs', 'transcript.jsonl'),
    }));
  }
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

export async function readContext(sessionId, hint = {}) {
  let rawTitle = hint.currentTitle || '';
  let summary = '';
  try {
    const res = await callConversationService('GetConversation', { conversationId: sessionId });
    const c = res?.conversation || res;
    if (c) {
      rawTitle = c.annotations?.title || c.state?.summary || rawTitle;
      summary = c.state?.summary || '';
    }
  } catch {}

  const tPath = resolveCompactTranscriptPath(hint.transcriptPath, sessionId);
  const { userMessages, lastAssistant } = parseAgyTranscript(tPath);
  if (userMessages.length === 0 && summary) {
    userMessages.push(summary);
  }
  if (hint.prompt && (!userMessages.length || userMessages[userMessages.length - 1] !== hint.prompt)) {
    userMessages.push(hint.prompt);
  }
  return {
    sessionId,
    rawTitle,
    userMessages,
    assistantMessage: lastAssistant,
    cwd: hint.cwd || '',
    transcriptPath: tPath,
  };
}

export async function writeTitle(sessionId, newTitle) {
  if (!sessionId) return { ok: false, error: 'Missing Antigravity conversationId' };
  try {
    await callConversationService('UpdateConversation', {
      conversationId: sessionId,
      annotations: { title: newTitle },
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}
