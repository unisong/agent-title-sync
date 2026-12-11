import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseTitlePrefix } from '../title-utils.mjs';

export const CLAUDE_DIR = path.join(os.homedir(), '.claude');
export const CLAUDE_PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');

function extractTextFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const blk of content) {
    if (typeof blk === 'string') parts.push(blk);
    else if (blk && blk.type === 'text' && typeof blk.text === 'string') parts.push(blk.text);
  }
  return parts.join('\n').trim();
}

function isRealUserPrompt(obj, text) {
  if (!text) return false;
  if (obj.isMeta) return false;
  if (/^<(?:local-command|command-name|command-message|command-args|system-reminder|system-message|task-notification|teammate-message)/i.test(text)) return false;
  return true;
}

function readHeadTailLines(filePath, maxBytes = 512 * 1024) {
  const st = fs.statSync(filePath);
  if (st.size <= maxBytes * 2) {
    return fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const headBuf = Buffer.alloc(maxBytes);
    const tailBuf = Buffer.alloc(maxBytes);
    fs.readSync(fd, headBuf, 0, maxBytes, 0);
    fs.readSync(fd, tailBuf, 0, maxBytes, Math.max(0, st.size - maxBytes));
    const headLines = headBuf.toString('utf8').split('\n').slice(0, -1);
    const tailLines = tailBuf.toString('utf8').split('\n').slice(1);
    return [...headLines, ...tailLines].filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

export function findTranscriptPath(sessionId, hintPath = '') {
  if (hintPath && fs.existsSync(hintPath)) return hintPath;
  if (!sessionId || !fs.existsSync(CLAUDE_PROJECTS_DIR)) return '';
  const targetName = `${sessionId}.jsonl`;
  for (const proj of fs.readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true })) {
    if (!proj.isDirectory()) continue;
    const candidate = path.join(CLAUDE_PROJECTS_DIR, proj.name, targetName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

export function parseClaudeTranscript(filePath, { fullScan = false } = {}) {
  const st = fs.statSync(filePath);
  const lines = fullScan && st.size <= 64 * 1024 * 1024
    ? fs.readFileSync(filePath, 'utf8').split('\n')
    : readHeadTailLines(filePath);
  let sessionId = path.basename(filePath, '.jsonl');
  let cwd = '';
  let customTitle = '';
  let aiTitle = '';
  let summary = '';
  const userMessages = [];
  let lastAssistant = '';

  for (const line of lines) {
    if (!line) continue;
    if (
      fullScan &&
      !line.includes('"user"') &&
      !line.includes('"assistant"') &&
      !line.includes('custom-title') &&
      !line.includes('ai-title') &&
      !line.includes('"summary"')
    ) {
      continue;
    }
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj.sessionId && typeof obj.sessionId === 'string') sessionId = obj.sessionId;
    if (obj.cwd && !cwd) cwd = obj.cwd;
    if (obj.type === 'custom-title' && typeof obj.customTitle === 'string') {
      customTitle = obj.customTitle;
    } else if (obj.type === 'ai-title' && typeof obj.aiTitle === 'string') {
      aiTitle = obj.aiTitle;
    } else if (obj.type === 'summary' && typeof obj.summary === 'string') {
      summary = obj.summary;
    } else if (obj.type === 'user' && obj.message) {
      const text = extractTextFromContent(obj.message.content);
      if (isRealUserPrompt(obj, text)) userMessages.push(text);
    } else if (obj.type === 'assistant' && obj.message) {
      const text = extractTextFromContent(obj.message.content);
      if (text) lastAssistant = text;
    }
  }

  const rawTitle = customTitle || aiTitle || summary || (userMessages[0] ? userMessages[0].slice(0, 60) : '');
  return {
    sessionId,
    cwd,
    rawTitle,
    customTitle,
    userMessages,
    lastAssistant,
    transcriptPath: filePath,
  };
}

export async function listSessions({ limit = 30 } = {}) {
  if (!fs.existsSync(CLAUDE_PROJECTS_DIR)) return [];
  const files = [];
  for (const proj of fs.readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true })) {
    if (!proj.isDirectory()) continue;
    const pdir = path.join(CLAUDE_PROJECTS_DIR, proj.name);
    let entries;
    try { entries = fs.readdirSync(pdir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      const fp = path.join(pdir, e.name);
      try {
        const st = fs.statSync(fp);
        if (st.size < 100) continue;
        files.push({ fp, mtimeMs: st.mtimeMs });
      } catch {}
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out = [];
  for (const item of files.slice(0, limit)) {
    try {
      const parsed = parseClaudeTranscript(item.fp);
      if (!parsed.rawTitle && parsed.userMessages.length === 0) continue;
      const { status, coreTitle } = parseTitlePrefix(parsed.rawTitle);
      out.push({
        agent: 'claude',
        id: parsed.sessionId,
        title: parsed.rawTitle,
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
  const fp = findTranscriptPath(sessionId, hint.transcriptPath);
  if (!fp) {
    return {
      sessionId,
      rawTitle: hint.currentTitle || '',
      userMessages: hint.prompt ? [hint.prompt] : [],
      assistantMessage: '',
      cwd: hint.cwd || '',
    };
  }
  const parsed = parseClaudeTranscript(fp, { fullScan: true });
  const userMessages = [...parsed.userMessages];
  if (hint.prompt && (!userMessages.length || userMessages[userMessages.length - 1] !== hint.prompt)) {
    userMessages.push(hint.prompt);
  }
  return {
    sessionId: parsed.sessionId,
    rawTitle: parsed.rawTitle,
    userMessages,
    assistantMessage: parsed.lastAssistant,
    cwd: parsed.cwd || hint.cwd || '',
    transcriptPath: fp,
  };
}

export async function writeTitle(sessionId, newTitle, hint = {}) {
  const fp = findTranscriptPath(sessionId, hint.transcriptPath);
  if (!fp) {
    return { ok: false, error: `Claude transcript not found for ${sessionId}` };
  }
  const record = JSON.stringify({
    type: 'custom-title',
    customTitle: newTitle,
    sessionId,
  });
  let needsLeadingNewline = false;
  try {
    const st = fs.statSync(fp);
    if (st.size > 0) {
      const fd = fs.openSync(fp, 'r');
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, st.size - 1);
      fs.closeSync(fd);
      if (b[0] !== 0x0a) needsLeadingNewline = true;
    }
  } catch {}
  fs.appendFileSync(fp, (needsLeadingNewline ? '\n' : '') + record + '\n', 'utf8');
  return { ok: true, transcriptPath: fp };
}
