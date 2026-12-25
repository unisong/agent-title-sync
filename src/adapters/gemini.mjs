import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJson } from '../config.mjs';
import { parseTitlePrefix } from '../title-utils.mjs';

export const GEMINI_TMP_DIR = path.join(os.homedir(), '.gemini', 'tmp');

function extractGeminiContent(msg) {
  if (typeof msg?.content === 'string') return msg.content.trim();
  if (Array.isArray(msg?.content)) {
    return msg.content
      .map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (Array.isArray(msg?.parts)) {
    return msg.parts
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return '';
}

function parseGeminiChat(filePath, raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))) {
  const sessionId = raw.sessionId || path.basename(filePath, '.json');
  const userMessages = [];
  let lastAssistant = '';
  for (const m of raw.messages || []) {
    const type = String(m.type || m.role || '').toLowerCase();
    const txt = extractGeminiContent(m);
    if (!txt) continue;
    if (type === 'user') userMessages.push(txt);
    else if (type === 'gemini' || type === 'model' || type === 'assistant') lastAssistant = txt;
  }
  const title = raw.title || raw.summary || (userMessages[0] ? userMessages[0].slice(0, 60) : '');
  return {
    sessionId,
    title,
    titleSource: raw.title ? 'unknown' : 'automatic',
    userMessages,
    lastAssistant,
    updatedAt: raw.lastUpdated ? Date.parse(raw.lastUpdated) : fs.statSync(filePath).mtimeMs,
    transcriptPath: filePath,
  };
}

function findGeminiChatFile(sessionId, hintPath = '') {
  if (hintPath && fs.existsSync(hintPath)) return hintPath;
  if (!sessionId || !fs.existsSync(GEMINI_TMP_DIR)) return '';
  for (const hashDir of fs.readdirSync(GEMINI_TMP_DIR, { withFileTypes: true })) {
    if (!hashDir.isDirectory()) continue;
    const chatsDir = path.join(GEMINI_TMP_DIR, hashDir.name, 'chats');
    if (!fs.existsSync(chatsDir)) continue;
    for (const f of fs.readdirSync(chatsDir)) {
      if (!f.endsWith('.json')) continue;
      if (f.includes(sessionId)) return path.join(chatsDir, f);
    }
  }
  return '';
}

export async function listSessions({ limit = 30 } = {}) {
  if (!fs.existsSync(GEMINI_TMP_DIR)) return [];
  const files = [];
  for (const hashDir of fs.readdirSync(GEMINI_TMP_DIR, { withFileTypes: true })) {
    if (!hashDir.isDirectory()) continue;
    const chatsDir = path.join(GEMINI_TMP_DIR, hashDir.name, 'chats');
    if (!fs.existsSync(chatsDir)) continue;
    for (const f of fs.readdirSync(chatsDir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith('.json')) continue;
      const fp = path.join(chatsDir, f.name);
      try {
        const st = fs.statSync(fp);
        if (st.size > 50) files.push({ fp, mtimeMs: st.mtimeMs });
      } catch {}
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out = [];
  for (const item of files.slice(0, limit)) {
    try {
      const parsed = parseGeminiChat(item.fp);
      if (!parsed.title && parsed.userMessages.length === 0) continue;
      const { status, coreTitle } = parseTitlePrefix(parsed.title);
      out.push({
        agent: 'gemini',
        id: parsed.sessionId,
        title: parsed.title,
        titleSource: parsed.titleSource,
        coreTitle,
        status,
        cwd: '',
        updatedAt: parsed.updatedAt || item.mtimeMs,
        transcriptPath: item.fp,
      });
    } catch {}
  }
  return out;
}

export function readTitle(sessionId, hint = {}) {
  const fp = findGeminiChatFile(sessionId, hint.transcriptPath);
  if (!fp) throw new Error(`Gemini CLI session not found for ${sessionId}`);
  const { title, titleSource } = parseGeminiChat(fp);
  return { rawTitle: title, titleSource };
}

export async function readContext(sessionId, hint = {}) {
  const fp = findGeminiChatFile(sessionId, hint.transcriptPath);
  if (!fp) {
    return {
      sessionId,
      rawTitle: hint.currentTitle || '',
      userMessages: hint.prompt ? [hint.prompt] : [],
      assistantMessage: '',
      cwd: hint.cwd || '',
    };
  }
  const parsed = parseGeminiChat(fp);
  const userMessages = [...parsed.userMessages];
  if (hint.prompt && (!userMessages.length || userMessages[userMessages.length - 1] !== hint.prompt)) {
    userMessages.push(hint.prompt);
  }
  return {
    sessionId: parsed.sessionId,
    rawTitle: parsed.title,
    titleSource: parsed.titleSource,
    userMessages,
    assistantMessage: parsed.lastAssistant,
    cwd: hint.cwd || '',
    transcriptPath: fp,
  };
}

export async function writeTitle(sessionId, newTitle, hint = {}) {
  const fp = findGeminiChatFile(sessionId, hint.transcriptPath);
  if (!fp) return { ok: false, error: `Gemini CLI session not found for ${sessionId}` };
  try {
    const expectedContent = fs.readFileSync(fp, 'utf8');
    const raw = JSON.parse(expectedContent);
    if (hint.expectedTitle !== undefined && parseGeminiChat(fp, raw).title !== hint.expectedTitle) {
      return { ok: false, titleChanged: true, error: 'Title changed before write' };
    }
    raw.title = newTitle;
    raw.summary = newTitle;
    if (!atomicWriteJson(fp, raw, { expectedContent })) {
      return { ok: false, titleChanged: true, error: 'Gemini session changed before write' };
    }
    return { ok: true, transcriptPath: fp };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}
