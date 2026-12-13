import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseTitlePrefix } from '../title-utils.mjs';
import { toolPhase } from '../progress.mjs';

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

function* reverseRecords(filePath, size, titlesOnly = false) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.alloc(512 * 1024);
    let partial = Buffer.alloc(0);
    let offset = size;
    while (offset > 0) {
      const length = Math.min(offset, chunk.length);
      offset -= length;
      const bytes = fs.readSync(fd, chunk, 0, length, offset);
      const data = Buffer.concat([chunk.subarray(0, bytes), partial]);
      const start = offset ? data.indexOf(10) + 1 : 0;
      partial = offset ? data.subarray(0, start || data.length) : null;
      if (offset && !start) continue;
      if (titlesOnly && !data.includes('custom-title') && !data.includes('ai-title') && !data.includes('"summary"')) continue;
      for (const line of data.subarray(start).toString('utf8').split('\n').reverse()) {
        if (!line || (titlesOnly && !/custom-title|ai-title|"summary"/.test(line))) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        if (record) yield record;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

function readLatestTitles(filePath, size) {
  const found = {};
  for (const record of reverseRecords(filePath, size, true)) {
    if (record.type === 'custom-title' && typeof record.customTitle === 'string') {
      found.customTitle ??= record.customTitle;
      if (found.customTitle) return found;
    }
    if (record.type === 'ai-title' && typeof record.aiTitle === 'string') found.aiTitle ??= record.aiTitle;
    if (record.type === 'summary' && typeof record.summary === 'string') found.summary ??= record.summary;
  }
  return found;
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

  if (st.size > (fullScan ? 64 : 1) * 1024 * 1024) {
    ({ customTitle = '', aiTitle = '', summary = '' } = readLatestTitles(filePath, st.size));
  }
  const rawTitle = customTitle || aiTitle || summary || (userMessages[0] ? userMessages[0].slice(0, 60) : '');
  return {
    sessionId,
    cwd,
    rawTitle,
    titleSource: customTitle ? 'manual' : 'automatic',
    customTitle,
    userMessages,
    lastAssistant,
    transcriptPath: filePath,
  };
}

export function readActivity(sessionId, { transcriptPath } = {}) {
  const file = findTranscriptPath(sessionId, transcriptPath);
  if (!file) return;
  const finished = new Map();
  const settledTasks = new Set();
  const progress = { activityAt: 0, phase: '', step: '', inFlight: false };
  let planSeen = false;
  try {
    for (const record of reverseRecords(file, fs.statSync(file).size)) {
      if (record.isSidechain || (record.sessionId && record.sessionId !== sessionId)) continue;
      const at = typeof record.timestamp === 'number' ? record.timestamp : Date.parse(record.timestamp);
      const blocks = Array.isArray(record.message?.content) ? record.message.content : [];
      const text = record.type === 'user' ? extractTextFromContent(record.message?.content) : '';
      const interrupted = /^\[Request interrupted by user(?: for tool use)?\]$/i.test(text);
      const ended = (record.type === 'system' && record.subtype === 'turn_duration') ||
        (record.type === 'assistant' && record.message?.stop_reason === 'end_turn');
      if (ended || interrupted) {
        if (!(at > 0) || progress.activityAt) return;
        return { event: interrupted ? 'error' : 'stop', at, ...(interrupted ? { interrupted } : {}),
          progress: { ...progress, activityAt: at, step: interrupted ? '本轮中断' : '本轮结束' } };
      }
      const results = blocks.filter(block => block?.type === 'tool_result');
      if (record.type === 'user' && !results.length && isRealUserPrompt(record, text)) {
        if (!(at > 0)) return;
        progress.activityAt = Math.max(progress.activityAt, at);
        progress.step ||= '收到任务';
        return { event: 'start', at, progress };
      }
      if (!(at > 0)) continue;
      if (text.startsWith('<task-notification>') && /<status>(?:completed|failed|stopped|cancelled)<\/status>/.test(text)) {
        const taskId = text.match(/<task-id>([^<]+)<\/task-id>/)?.[1];
        if (taskId) settledTasks.add(taskId);
        progress.step ||= '后台作业结束';
      } else if (record.type === 'user' && results.length) {
        for (const result of results) if (result.tool_use_id) finished.set(result.tool_use_id, !result.is_error);
        const result = record.toolUseResult;
        const taskId = result?.backgroundTaskId || (result?.isAsync && result.agentId);
        if (taskId && !settledTasks.has(taskId)) {
          progress.inFlight = true;
          progress.step ||= '启动后台作业';
        } else progress.step ||= '工具返回结果';
      } else if (record.type === 'assistant') {
        for (const block of blocks.slice().reverse()) {
          if (block?.type !== 'tool_use' || !block.id) continue;
          progress.phase ||= toolPhase(block.name, block.input?.command);
          if (!finished.has(block.id)) {
            progress.inFlight = true;
            if (block.name === 'AskUserQuestion') progress.waiting = 'waiting';
            if (block.name === 'ExitPlanMode') progress.waiting = 'review';
          } else if (finished.get(block.id) && block.name === 'TodoWrite' && !planSeen) {
            planSeen = true;
            const todos = block.input?.todos;
            if (Array.isArray(todos) && todos.length && todos.every(todo => ['completed', 'pending', 'in_progress'].includes(todo?.status))) {
              progress.total = todos.length;
              progress.completed = todos.filter(todo => todo.status === 'completed').length;
            }
          }
          progress.step ||= '调用工具';
        }
        progress.step ||= '模型输出';
      } else if (record.type === 'progress') progress.step ||= '工具报告进度';
      else continue;
      progress.activityAt = Math.max(progress.activityAt, at);
    }
  } catch {}
}

export async function listSessions({ limit = 30, activityIds } = {}) {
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
      const activity = activityIds?.has(parsed.sessionId) && readActivity(parsed.sessionId, { transcriptPath: item.fp });
      out.push({
        agent: 'claude',
        id: parsed.sessionId,
        title: parsed.rawTitle,
        titleSource: parsed.titleSource,
        coreTitle,
        status,
        cwd: parsed.cwd,
        updatedAt: item.mtimeMs,
        ...(activity ? { activity } : {}),
        transcriptPath: item.fp,
      });
    } catch {}
  }
  return out;
}

export function readTitle(sessionId, hint = {}) {
  const fp = findTranscriptPath(sessionId, hint.transcriptPath);
  if (!fp) throw new Error(`Claude transcript not found for ${sessionId}`);
  const { rawTitle, titleSource } = parseClaudeTranscript(fp);
  return { rawTitle, titleSource };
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
    titleSource: parsed.titleSource,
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
  if (hint.expectedTitle !== undefined && readTitle(sessionId, hint).rawTitle !== hint.expectedTitle) {
    return { ok: false, titleChanged: true, error: 'Title changed before write' };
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
