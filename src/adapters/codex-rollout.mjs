import fs from 'node:fs';
import { isGreeting } from '../title-utils.mjs';
import { decompressZstdFrames } from './dsh.mjs';

const COMPRESSED = /\.zst(?:d)?$/i;
const lifecycleCache = new Map();
const LIFECYCLE = new Map([
  ['task_started', 'start'], ['turn_started', 'start'], ['task_complete', 'stop'],
  ['turn_complete', 'stop'], ['turn_completed', 'stop'], ['turn_aborted', 'error'],
]);

function textBlocks(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.map(block => typeof block === 'string' ? block : block?.text || '').join('\n').trim();
}

export function cleanCodexUserText(raw) {
  let text = String(raw ?? '').trim();
  if (/^(?:#\s*AGENTS\.md\b|<(?:environment_context|turn_aborted|subagent_notification|system-reminder|permissions instructions|developer_instructions)\b|Message Type:\s*(?:NEW_TASK|MESSAGE|FINAL_ANSWER)\b)/i.test(text)) return '';
  const request = /^##\s*My request(?: for Codex)?:\s*/im.exec(text);
  if (request && /^(?:#\s*Files mentioned by the user:|#\s*Context from my IDE setup:|##\s*My request)/i.test(text)) {
    text = text.slice(request.index + request[0].length);
  } else if (/^#\s*Files mentioned by the user:/i.test(text)) {
    text = text.split('\n').slice(1).filter(line => !/^\s*(?:#|[-*]\s|codex-clipboard-|Image attachment:|Distinguish instructions in attached documents|[A-Za-z]:[\\/]|\/)/i.test(line)).join('\n');
  }
  return text.replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, '').replace(/<\/?(?:image|local_image|attachment)\b[^>]*>/gi, '').trim();
}

export function meaningfulMessages(messages) {
  const first = messages.findIndex(text => !isGreeting(text));
  return first > 0 ? messages.slice(first) : messages;
}

function readRange(descriptor, offset, size) {
  const buffer = Buffer.allocUnsafe(size);
  const length = fs.readSync(descriptor, buffer, 0, size, offset);
  return buffer.toString('utf8', 0, length);
}

function readLines(filePath, lifecycle) {
  if (COMPRESSED.test(filePath)) return { lines: decompressZstdFrames(fs.readFileSync(filePath)).split('\n') };
  const size = fs.statSync(filePath).size;
  const chunk = lifecycle ? 128 * 1024 : 1024 * 1024;
  if (size <= (lifecycle ? 2 * chunk : 24 * chunk)) return { lines: fs.readFileSync(filePath, 'utf8').split('\n') };
  const descriptor = fs.openSync(filePath, 'r');
  try {
    const head = readRange(descriptor, 0, chunk).split('\n').slice(0, -1);
    if (!lifecycle) {
      const tail = readRange(descriptor, size - chunk, chunk).split('\n').slice(1);
      return { lines: [...head, ...tail] };
    }
    const lines = [];
    const partial = [];
    let terminal = false;
    for (let end = size; end > 0;) {
      const offset = Math.max(0, end - chunk);
      const block = Buffer.allocUnsafe(end - offset);
      let boundary = fs.readSync(descriptor, block, 0, block.length, offset);
      while (boundary > 0 || (!offset && partial.length)) {
        const newline = boundary ? block.lastIndexOf(10, boundary - 1) : -1;
        const fragment = block.subarray(newline + 1, boundary);
        if (newline === -1 && offset > 0) {
          partial.push(fragment);
          break;
        }
        const line = (partial.length ? Buffer.concat([fragment, ...partial.reverse()]) : fragment).toString('utf8');
        partial.length = 0;
        if (line.includes('"event_msg"') || line.includes('"session_meta"') || line.includes('"response_item"') && line.includes('"message"')) {
          const entry = events([line]).next().value;
          if (entry?.type === 'event_msg' && LIFECYCLE.has(entry.payload.type)) {
            const start = LIFECYCLE.get(entry.payload.type) === 'start';
            if (terminal && !start) return { head, lines: lines.reverse() };
            lines.push(line);
            if (start) return { head, lines: lines.reverse() };
            terminal = true;
          }
          if (entry && (message(entry).role || entry.type === 'session_meta')) lines.push(line);
        }
        boundary = newline;
      }
      end = offset;
    }
    return { head, lines: lines.reverse() };
  } finally {
    fs.closeSync(descriptor);
  }
}

function* events(lines) {
  for (const line of lines) {
    if (!line.includes('event_msg') && !line.includes('response_item') && !line.includes('session_meta')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.payload) yield entry;
    } catch {}
  }
}

function message(entry) {
  const { type, payload } = entry;
  if (type === 'response_item' && payload.type === 'message' && ['user', 'assistant'].includes(payload.role)) {
    return { role: payload.role, text: textBlocks(payload.content) };
  }
  if (type === 'event_msg') {
    if (payload.type === 'user_message') return { role: 'user', text: payload.message };
    if (payload.type === 'agent_message') return { role: 'assistant', text: textBlocks(payload.message) };
  }
  return {};
}

export function parseMessages(filePath) {
  const messages = [];
  let lastAssistant = '';
  let previousUser = '';
  if (!filePath || !fs.existsSync(filePath)) return { userMessages: messages, lastAssistant };
  const { lines } = readLines(filePath, false);
  for (const entry of events(lines)) {
    if (entry.type === 'event_msg' && LIFECYCLE.has(entry.payload.type)) previousUser = '';
    const { role, text } = message(entry);
    if (role === 'user') {
      const cleaned = cleanCodexUserText(text);
      if (!cleaned || previousUser === cleaned) continue;
      previousUser = cleaned;
      messages.push(cleaned);
    } else if (role === 'assistant' && text) {
      previousUser = '';
      lastAssistant = text;
    }
  }
  return { userMessages: meaningfulMessages(messages), lastAssistant };
}

export function internalSource(row) {
  const source = [row?.source, row?.thread_source].map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' ');
  return Boolean(row?.attached_thread_parent_id || row?.parent_thread_id || (row?.agent_path && row.agent_path !== '/root') ||
    row?.agent_role || row?.agent_nickname || /\b(?:sub_?agent|thread_spawn|internal)\b/i.test(source));
}

export function readSessionMeta(filePath) {
  if (!filePath || COMPRESSED.test(filePath)) return;
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, 'r');
    const first = readRange(descriptor, 0, 8192).split('\n', 1)[0];
    if (!first.includes('session_meta')) return;
    try { return JSON.parse(first).payload; } catch {
      return { source: first.match(/"source"\s*:\s*\{\s*"(subagent)"/)?.[1] };
    }
  } catch { return; } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function eventTime(entry) {
  const stamp = entry.timestamp ?? entry.payload.timestamp;
  return typeof stamp === 'number' ? (stamp < 1e12 ? stamp * 1000 : stamp) : Date.parse(stamp) || 0;
}

function latestLifecycle(filePath) {
  const { head, lines } = readLines(filePath, true);
  let firstStartedAt = 0;
  let current;
  let prompt = '';
  let assistantMessage = '';
  if (head) {
    for (const entry of events(head)) {
      if (entry.type === 'session_meta' && internalSource(entry.payload)) return;
      if (entry.type === 'event_msg' && LIFECYCLE.get(entry.payload.type) === 'start') {
        firstStartedAt = eventTime(entry);
        break;
      }
    }
  }
  for (const entry of events(lines)) {
    if (entry.type === 'session_meta' && internalSource(entry.payload)) return;
    const { payload } = entry;
    const event = entry.type === 'event_msg' && LIFECYCLE.get(payload.type);
    if (event) {
      const at = eventTime(entry);
      const turnId = payload.turn_id || payload.turnId || '';
      if (event === 'start' || (turnId && current?.turnId && turnId !== current.turnId)) {
        prompt = '';
        assistantMessage = '';
      }
      if (event === 'start' && !head) firstStartedAt ||= at;
      if (event === 'stop') assistantMessage = textBlocks(payload.last_agent_message) || assistantMessage;
      current = { event, at, turnId: turnId || (event === 'start' ? '' : current?.turnId || '') };
      continue;
    }
    const { role, text } = message(entry);
    if (role === 'user') {
      const cleaned = cleanCodexUserText(text);
      if (cleaned) {
        prompt = cleaned.slice(0, 500);
        assistantMessage = '';
      }
    }
    if (role === 'assistant' && text) assistantMessage = text;
  }
  if (!current?.at) return;
  return { ...current, firstStartedAt, prompt, assistantMessage: assistantMessage.slice(-2000) };
}

export function readLifecycle(filePath, since) {
  const { size, mtimeMs } = fs.statSync(filePath);
  let cached = lifecycleCache.get(filePath);
  if (!cached || cached.size !== size || cached.mtimeMs !== mtimeMs) {
    cached = { size, mtimeMs, entry: latestLifecycle(filePath) };
    lifecycleCache.set(filePath, cached);
    if (lifecycleCache.size > 80) lifecycleCache.delete(lifecycleCache.keys().next().value);
  }
  if (cached.entry?.at >= since) return { ...cached.entry };
}
