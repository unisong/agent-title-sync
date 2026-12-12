import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR, loadState, atomicWriteJson } from '../config.mjs';
import { parseTitlePrefix } from '../title-utils.mjs';

export const CURSOR_DIR = path.join(os.homedir(), '.cursor');
export const CURSOR_PROJECTS_DIR = path.join(CURSOR_DIR, 'projects');
const CURSOR_TITLES_INDEX = path.join(DATA_DIR, 'cursor-titles.json');

function readCursorIndex(strict = false) {
  if (!fs.existsSync(CURSOR_TITLES_INDEX)) return {};
  try {
    return JSON.parse(fs.readFileSync(CURSOR_TITLES_INDEX, 'utf8')) || {};
  } catch (error) {
    if (strict) throw error;
    return {};
  }
}

function writeCursorIndex(map) {
  atomicWriteJson(CURSOR_TITLES_INDEX, map);
}

function extractCursorText(obj) {
  if (!obj) return '';
  if (typeof obj.content === 'string') return obj.content.trim();
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((b) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (typeof obj.text === 'string') return obj.text.trim();
  if (Array.isArray(obj.parts)) {
    return obj.parts
      .map((b) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return '';
}

function parseTranscriptFile(filePath) {
  const userMessages = [];
  let lastAssistant = '';
  if (!filePath || !fs.existsSync(filePath)) return { userMessages, lastAssistant };
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return { userMessages, lastAssistant };
    if (raw.startsWith('{') && !raw.includes('\n{')) {
      const obj = JSON.parse(raw);
      const msgs = Array.isArray(obj.messages) ? obj.messages : Array.isArray(obj.conversation) ? obj.conversation : [];
      for (const m of msgs) {
        const role = String(m.role || m.type || '').toLowerCase();
        const text = extractCursorText(m);
        if (role === 'user' && text) userMessages.push(text);
        else if ((role === 'assistant' || role === 'agent') && text) lastAssistant = text;
      }
      return { userMessages, lastAssistant };
    }
    for (const line of raw.split('\n').filter(Boolean)) {
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const role = String(o.role || o.type || '').toLowerCase();
      const text = extractCursorText(o);
      if (role === 'user' && text) userMessages.push(text);
      else if ((role === 'assistant' || role === 'agent') && text) lastAssistant = text;
    }
  } catch {}
  return { userMessages, lastAssistant };
}

function findCursorTranscript(sessionId, hintPath = '') {
  if (hintPath && fs.existsSync(hintPath)) return hintPath;
  if (!sessionId || !fs.existsSync(CURSOR_PROJECTS_DIR)) return '';
  for (const proj of fs.readdirSync(CURSOR_PROJECTS_DIR, { withFileTypes: true })) {
    if (!proj.isDirectory()) continue;
    const tdir = path.join(CURSOR_PROJECTS_DIR, proj.name, 'agent-transcripts');
    if (!fs.existsSync(tdir)) continue;
    for (const ext of ['.jsonl', '.json', '.txt']) {
      const cand = path.join(tdir, `${sessionId}${ext}`);
      if (fs.existsSync(cand)) return cand;
    }
  }
  return '';
}

export async function listSessions({ limit = 30 } = {}) {
  const index = readCursorIndex();
  const state = loadState();
  const seen = new Map();

  for (const [key, rec] of Object.entries(state.sessions || {})) {
    if (!key.startsWith('cursor:')) continue;
    const id = rec.sessionId || key.slice(7);
    const title = index[id]?.title || rec.lastWrittenTitle || rec.coreTitle || '';
    const { status, coreTitle } = parseTitlePrefix(title);
    seen.set(id, {
      agent: 'cursor',
      id,
      title,
      storedTitle: index[id]?.title || '',
      titleSource: index[id]?.title ? 'unknown' : 'automatic',
      coreTitle: coreTitle || rec.coreTitle || '',
      status: status || rec.status || '',
      cwd: rec.cwd || '',
      updatedAt: rec.updatedAt || index[id]?.updatedAt || Date.now(),
      transcriptPath: rec.transcriptPath || '',
    });
  }

  if (fs.existsSync(CURSOR_PROJECTS_DIR)) {
    const files = [];
    for (const proj of fs.readdirSync(CURSOR_PROJECTS_DIR, { withFileTypes: true })) {
      if (!proj.isDirectory()) continue;
      const tdir = path.join(CURSOR_PROJECTS_DIR, proj.name, 'agent-transcripts');
      if (!fs.existsSync(tdir)) continue;
      for (const f of fs.readdirSync(tdir, { withFileTypes: true })) {
        if (!f.isFile() || !/\.(json|jsonl)$/.test(f.name)) continue;
        const fp = path.join(tdir, f.name);
        try {
          const st = fs.statSync(fp);
          if (st.size > 30) files.push({ id: f.name.replace(/\.(json|jsonl)$/, ''), fp, mtimeMs: st.mtimeMs });
        } catch {}
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of files.slice(0, limit)) {
      if (seen.has(item.id)) continue;
      const parsed = parseTranscriptFile(item.fp);
      const rawTitle = index[item.id]?.title || parsed.userMessages[0]?.slice(0, 60) || '';
      if (!rawTitle) continue;
      const { status, coreTitle } = parseTitlePrefix(rawTitle);
      seen.set(item.id, {
        agent: 'cursor',
        id: item.id,
        title: rawTitle,
        storedTitle: index[item.id]?.title || '',
        titleSource: index[item.id]?.title ? 'unknown' : 'automatic',
        coreTitle,
        status,
        cwd: '',
        updatedAt: item.mtimeMs,
        transcriptPath: item.fp,
      });
    }
  }

  return [...seen.values()]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, limit);
}

export function readTitle(sessionId) {
  const rawTitle = readCursorIndex(true)[sessionId]?.title || '';
  return { rawTitle, titleSource: rawTitle ? 'unknown' : 'automatic' };
}

export async function readContext(sessionId, hint = {}) {
  const fp = findCursorTranscript(sessionId, hint.transcriptPath);
  const { userMessages, lastAssistant } = parseTranscriptFile(fp);
  if (hint.prompt && (!userMessages.length || userMessages[userMessages.length - 1] !== hint.prompt)) {
    userMessages.push(hint.prompt);
  }
  return {
    sessionId,
    ...readTitle(sessionId),
    userMessages,
    assistantMessage: lastAssistant,
    cwd: hint.cwd || '',
    transcriptPath: fp,
  };
}

export async function writeTitle(sessionId, newTitle, hint = {}) {
  if (!sessionId) return { ok: false, error: 'Missing Cursor sessionId' };
  const index = readCursorIndex(true);
  if (hint.expectedTitle !== undefined && (index[sessionId]?.title || '') !== hint.expectedTitle) {
    return { ok: false, titleChanged: true, error: 'Title changed before write' };
  }
  index[sessionId] = { title: newTitle, updatedAt: Date.now() };
  writeCursorIndex(index);
  return { ok: true, sidecar: CURSOR_TITLES_INDEX };
}
