import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DSH_TITLE_BYTES } from '../config.mjs';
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

export function parseDshSessionFile(filePath) {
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

  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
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
  }

  return {
    sessionId,
    cwd,
    rawTitle: latestTitle?.title || (userMessages[0] ? userMessages[0].slice(0, 60) : ''),
    titleSource: dshTitleSource(latestTitle),
    maxSeq,
    lastTurnEvent,
    lastTurnReason,
    userMessages,
    lastAssistant,
    transcriptPath: filePath,
  };
}

export async function listSessions({ limit = 30 } = {}) {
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
        files.push({ fp, mtimeMs: st.mtimeMs });
      } catch {}
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out = [];
  for (const item of files.slice(0, limit)) {
    try {
      const parsed = parseDshSessionFile(item.fp);
      if (!parsed.rawTitle && parsed.userMessages.length === 0) continue;
      const { status, coreTitle } = parseTitlePrefix(parsed.rawTitle);
      out.push({
        agent: 'dsh',
        id: parsed.sessionId,
        title: parsed.rawTitle,
        titleSource: parsed.titleSource,
        coreTitle,
        status,
        cwd: parsed.cwd,
        updatedAt: item.mtimeMs,
        transcriptPath: item.fp,
      });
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
    return { ok: true, transcriptPath: fp };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}
