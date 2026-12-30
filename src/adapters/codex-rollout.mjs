import fs from 'node:fs';
import { desktopOutcome, finalMessageTail, isGreeting } from '../title-utils.mjs';
import { toolPhase } from '../progress.mjs';
import { decompressZstdFrames } from './dsh.mjs';

const COMPRESSED = /\.zst(?:d)?$/i;
const lifecycleCache = new Map();
const LIFECYCLE = new Map([
  ['task_started', 'start'], ['turn_started', 'start'], ['task_complete', 'stop'],
  ['turn_complete', 'stop'], ['turn_completed', 'stop'], ['turn_aborted', 'error'],
  ['turn_failed', 'error'], ['task_failed', 'error'],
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
        if (line.includes('"event_msg"')) {
          const entry = events([line]).next().value;
          if (entry?.type === 'event_msg' && LIFECYCLE.has(entry.payload.type)) {
            const start = LIFECYCLE.get(entry.payload.type) === 'start';
            if (terminal && !start) return { head, lines: lines.reverse() };
            lines.push(line);
            if (start) return { head, lines: lines.reverse() };
            terminal = true;
          } else if (entry) lines.push(line);
        } else if (line.includes('"session_meta"') || line.includes('"response_item"') || line.includes('"tool"') || line.includes('"tool_output"')) lines.push(line);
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
    if (!line.includes('event_msg') && !line.includes('response_item') && !line.includes('session_meta') && !line.includes('"tool"') && !line.includes('"tool_output"')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.payload && typeof entry.payload === 'object') yield entry;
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
    } else if (role === 'assistant' && text && entry.payload.phase !== 'commentary') {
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

const PHASE_STEPS = { investigate: '排查问题', edit: '修改文件', test: '运行测试', publish: '发布版本' };
const REQUESTS = new Map([
  ['exec_approval_request', 'permission'], ['apply_patch_approval_request', 'permission'],
  ['approval_request', 'permission'], ['request_permissions', 'permission'], ['request_approval', 'permission'],
  ['request_user_input', 'waiting'], ['ask_user_question', 'waiting'], ['request_review', 'review'],
]);
const RESPONSES = new Map([
  ['exec_approval_response', 'permission'], ['apply_patch_approval_response', 'permission'],
  ['approval_response', 'permission'], ['request_permissions_response', 'permission'], ['permissions_response', 'permission'],
  ['request_user_input_response', 'waiting'], ['user_input_response', 'waiting'], ['review_response', 'review'],
]);
const ITEM_TOOLS = new Map([
  ['CommandExecution', 'exec_command'], ['FileChange', 'apply_patch'], ['WebSearch', 'web_search'],
  ['McpToolCall', 'mcp_tool_call'], ['DynamicToolCall', 'dynamic_tool_call'],
]);

function argumentsOf(payload) {
  const args = payload.arguments ?? payload.input;
  if (typeof args === 'object') return args || {};
  if (typeof args !== 'string' || !args.trimStart().startsWith('{')) return {};
  try { return JSON.parse(args) || {}; } catch { return {}; }
}

function updatePlan(progress, plan) {
  delete progress.completed;
  delete progress.total;
  if (!Array.isArray(plan) || !plan.length || !plan.every(item => ['completed', 'pending', 'in_progress', 'inProgress'].includes(item?.status))) return;
  progress.total = plan.length;
  progress.completed = plan.filter(item => item.status === 'completed').length;
}

function commandText(command) {
  if (!Array.isArray(command)) return typeof command === 'string' ? command : '';
  const wrapper = command.findIndex(value => /^-(?:command|c|lc)$/i.test(value));
  return command.slice(wrapper + 1).join(' ');
}

function activeSession(output) {
  if (typeof output !== 'string') return;
  return /^(?:Chunk ID: [\w-]+\r?\n)?(?:Wall time: [\d.]+ seconds\r?\n)?Process running with session ID (\d+)(?:\r?\n|$)/.exec(output.slice(0, 256))?.[1];
}

function desktopReceipt(payload) {
  const { item, thread_id: sessionId } = payload;
  if (item?.type !== 'McpToolCall' || item.server !== 'codex_app' || item.tool !== 'set_thread_title' ||
      item.status !== 'completed' || item.result?.isError !== false || !Array.isArray(item.result.content) ||
      !sessionId || item.arguments?.threadId !== sessionId || typeof item.arguments.title !== 'string') return;
  for (const content of item.result.content) {
    if (typeof content?.text !== 'string') continue;
    try {
      const result = JSON.parse(content.text);
      if (result?.ok !== false && result?.threadId === sessionId && result.title === item.arguments.title) {
        return { sessionId, title: result.title };
      }
    } catch {}
  }
}

function trackActivity(state, entry, role) {
  const { payload } = entry;
  const { progress, pending } = state;
  const item = payload.item;
  const type = payload.type ?? entry.type;
  const itemEvent = type === 'item_started' || type === 'item_completed';
  const call = payload.call_id ?? payload.callId ?? payload.request_id ?? payload.approval_id ?? item?.id ?? payload.id;
  const isOutput = /^(?:function_call|custom_tool_call|tool_call|tool_search|tool)_output$/.test(type) ||
    type === 'tool_result' || type === 'message' && payload.role === 'tool';
  const native = /^(exec_command|mcp_tool_call|patch_apply|web_search)_(begin|end)$/.exec(type);
  const response = RESPONSES.get(type);
  const itemRunning = itemEvent && /^(?:running|in_progress|inProgress)$/.test(item?.status);
  const completed = response || isOutput || native?.[2] === 'end' || type === 'item_completed' && !itemRunning && ITEM_TOOLS.has(item?.type);
  const started = ['function_call', 'custom_tool_call', 'tool_call', 'tool_search_call', 'tool'].includes(type) ||
    native?.[2] === 'begin' || (type === 'item_started' || itemRunning) && ITEM_TOOLS.has(item?.type);
  const nativeName = native?.[1] === 'patch_apply' ? 'apply_patch' : native?.[1];
  const name = String(payload.name || item?.tool || ITEM_TOOLS.get(item?.type) || nativeName || type).split(/__|\./).pop();
  const waiting = REQUESTS.get(type) || (started && REQUESTS.get(name));
  const at = eventTime(entry);
  if (at && at < state.current.at) return;
  if (started || waiting || role === 'user') delete state.desktopWrite;
  if (type === 'item_completed' && item?.tool === 'set_thread_title' && payload.turn_id && payload.turn_id === state.current.turnId) {
    state.desktopWrite = desktopReceipt(payload);
  }
  if (started || completed || waiting) {
    const args = started ? argumentsOf(payload) : {};
    const command = args.cmd ?? args.command ?? payload.command ?? item?.command;
    const key = call ?? (waiting || response || native?.[1] || 'unidentified');
    const sessionKey = name === 'write_stdin' && args.session_id != null ? `session:${args.session_id}` : undefined;
    const operation = pending.get(key) || pending.get(sessionKey);
    const phase = operation?.phase || toolPhase(name, commandText(command));
    if (completed) {
      if (isOutput && !operation && (!payload.turn_id || payload.turn_id !== state.current.turnId)) return;
      const session = operation?.command && activeSession(payload.output);
      if (response && operation?.waiting && operation.waiting !== response) return;
      if (response && operation?.tool && !/^(?:denied|declined|cancelled|canceled|abort|rejected)$/.test(payload.decision)) {
        pending.set(key, { phase, tool: true, command: operation.command });
      } else pending.delete(key);
      if (session) pending.set(`session:${session}`, { phase, tool: true });
      if (at && (operation || (payload.turn_id && payload.turn_id === state.current.turnId))) {
        progress.confirmedAt = Math.max(progress.confirmedAt || 0, at);
        if (response || (isOutput && operation?.answer)) progress.answeredAt = Math.max(progress.answeredAt || 0, at);
      }
    } else {
      if (sessionKey) pending.delete(sessionKey);
      pending.set(key, { phase, tool: operation?.tool || started && !waiting, waiting, waitingAt: waiting && at,
        answer: operation?.answer || ['request_permissions', 'request_user_input'].includes(name),
        command: operation?.command || name === 'exec_command' || name === 'write_stdin' });
    }
    if (name === 'update_plan' && started) updatePlan(progress, args.plan);
    const active = [...pending.values()];
    const request = active.findLast(record => record.waiting === 'permission') || active.findLast(record => record.waiting);
    if (request) {
      progress.waiting = request.waiting;
      progress.waitingAt = request.waitingAt || progress.activityAt;
    } else {
      delete progress.waiting;
      delete progress.waitingAt;
    }
    progress.inFlight = active.some(record => record.tool && !record.waiting);
    progress.phase = active.findLast(record => record.phase)?.phase || phase || progress.phase;
    progress.step = request ? '等待答复' : PHASE_STEPS[progress.phase] || (name === 'update_plan' ? '更新计划' : completed ? '收到工具结果' : '调用工具');
  } else if (['plan_update', 'plan_updated', 'update_plan', 'turn_plan_updated', 'turn/plan/updated'].includes(type)) {
    updatePlan(progress, payload.plan ?? payload.params?.plan);
    progress.step = '更新计划';
  } else if (role || type === 'reasoning' || type === 'agent_message' || itemEvent && ['AgentMessage', 'Reasoning'].includes(item?.type)) {
    if (!progress.inFlight && !progress.waiting && !progress.phase) progress.step = role === 'assistant' ? '生成回复' : '分析任务';
  } else return;
  progress.activityAt = Math.max(progress.activityAt, at);
}

function latestLifecycle(filePath, previous) {
  const { head, lines, resume } = lifecycleLines(filePath, previous);
  const state = resume || { firstStartedAt: 0, prompt: '', assistantMessage: '' };
  if (head) {
    for (const entry of events(head)) {
      if (entry.type === 'session_meta' && internalSource(entry.payload)) return;
      if (entry.type === 'event_msg' && LIFECYCLE.get(entry.payload.type) === 'start') {
        state.firstStartedAt = eventTime(entry);
        break;
      }
    }
  }
  for (const entry of events(lines)) {
    if (entry.type === 'session_meta' && internalSource(entry.payload)) return;
    const { payload } = entry;
    const current = state.current;
    const turnId = payload.turn_id || payload.turnId || '';
    let event = entry.type === 'event_msg' && LIFECYCLE.get(payload.type);
    if (event !== 'start' && turnId && current?.turnId && turnId !== current.turnId && current.event === 'start') continue;
    if (event) {
      const at = eventTime(entry);
      if (!at) continue;
      const interrupted = payload.type === 'turn_aborted' || /^(aborted|interrupted|cancelled|canceled)$/.test(payload.status);
      if (interrupted || payload.status === 'failed') event = 'error';
      if (event === 'start' || (turnId && current?.turnId && turnId !== current.turnId)) {
        state.prompt = '';
        state.assistantMessage = '';
        delete state.desktopWrite;
        state.startedAt = event === 'start' ? at : undefined;
        state.progress = state.startedAt ? { activityAt: at, phase: '', step: '开始任务', inFlight: false } : undefined;
        state.pending = new Map();
      }
      if (event === 'start' && !head) state.firstStartedAt ||= at;
      if (event === 'stop') state.assistantMessage = finalMessageTail(textBlocks(payload.last_agent_message) || state.assistantMessage, 2000);
      state.current = {
        event,
        at,
        turnId: turnId || (event === 'start' ? '' : current?.turnId || ''),
        terminalType: event === 'stop' || event === 'error' ? payload.type : undefined,
        completed: event === 'stop' && payload.type !== 'turn_aborted' && payload.status !== 'failed',
        ...(event === 'error' ? { interrupted } : {}),
      };
      if (event !== 'start' && state.progress) {
        state.pending.clear();
        delete state.progress.waiting;
        delete state.progress.waitingAt;
        Object.assign(state.progress, { activityAt: at, inFlight: false, step: interrupted ? '本轮中断' : event === 'error' ? '执行失败' : '本轮结束' });
      }
      continue;
    }
    if (current && current.event !== 'start') continue;
    const { role, text } = message(entry);
    if (role === 'user') {
      const cleaned = cleanCodexUserText(text);
      if (!cleaned) continue;
      state.prompt = cleaned.slice(0, 500);
      state.assistantMessage = '';
    }
    if (role === 'assistant' && text && payload.phase !== 'commentary') state.assistantMessage = finalMessageTail(text, 2000);
    if (current?.event === 'start') trackActivity(state, entry, role);
  }
  return state.current && state;
}

function lifecycleLines(filePath, { size, resume }) {
  if (resume) {
    const descriptor = fs.openSync(filePath, 'r');
    try {
      const offset = Math.max(0, resume.size - 128);
      if (readRange(descriptor, offset, resume.size - offset) === resume.boundary) {
        return { lines: readRange(descriptor, resume.size, size - resume.size).split('\n'), resume: resume.state };
      }
    } finally { fs.closeSync(descriptor); }
  }
  return readLines(filePath, true);
}

export function readLifecycle(filePath, since = 0) {
  const { size, mtimeMs, ino } = fs.statSync(filePath);
  let cached = lifecycleCache.get(filePath);
  if (!cached || cached.size !== size || cached.mtimeMs !== mtimeMs || cached.ino !== ino) {
    let boundary;
    if (!COMPRESSED.test(filePath)) {
      const descriptor = fs.openSync(filePath, 'r');
      try { boundary = readRange(descriptor, Math.max(0, size - 128), Math.min(128, size)); }
      finally { fs.closeSync(descriptor); }
    }
    const resume = cached?.state && cached.ino === ino && size > cached.size && size - cached.size <= 1024 * 1024 && cached.boundary?.endsWith('\n') ? cached : null;
    cached = { size, mtimeMs, ino, boundary, state: latestLifecycle(filePath, { size, resume }) };
    lifecycleCache.set(filePath, cached);
    if (lifecycleCache.size > 80) lifecycleCache.delete(lifecycleCache.keys().next().value);
  }
  if (cached.state?.current.at >= since) {
    const { current, startedAt, firstStartedAt, prompt, assistantMessage, progress, desktopWrite } = cached.state;
    return { ...current, startedAt, firstStartedAt, prompt, assistantMessage, ...(progress ? { progress: { ...progress } } : {}),
      ...(desktopWrite ? { desktopWrite: { ...desktopWrite } } : {}) };
  }
}

export function codexOutcome(entry, detail = 'done') {
  if (entry.event === 'error') return { status: 'error', statusDetail: entry.interrupted === false ? 'error' : 'interrupted' };
  return desktopOutcome(entry.completed && detail === 'error' ? 'done' : detail, entry.assistantMessage);
}

export function confirmedDesktopStop(record, live) {
  const { sessionId, turnId, rawTitle } = live;
  if (!['stop', 'error'].includes(live.event) || !sessionId || !record?.desktopTurn || !turnId || turnId !== record.turnId || record.fullyLocked || live.needsSync ||
      live.titleSource === 'manual' || !rawTitle || !record.lastWrittenCore || record.lastWrittenCore !== record.coreTitle) return;
  const matches = Object.keys(record.desktopTitles || {}).filter(key => record.desktopTitles[key] === rawTitle);
  const [statusDetail] = matches;
  if (matches.length !== 1 || !['done', 'waiting', 'review', 'error'].includes(statusDetail)) return;
  let lifecycle = live;
  if (live.at === undefined) {
    try { lifecycle = readLifecycle(live.transcriptPath || record.transcriptPath); } catch { return; }
  }
  if (lifecycle?.turnId !== turnId || lifecycle.desktopWrite?.sessionId !== sessionId) return;
  const receipt = record.desktopReceipt;
  const retitled = receipt && record.eventId === receipt.eventId && record.lastHookEvent === 'stop' &&
    rawTitle === record.lastWrittenTitle && statusDetail === receipt.detail && lifecycle.desktopWrite.title === receipt.title;
  if (!retitled && lifecycle.desktopWrite.title !== rawTitle) return;
  const assistantMessage = (lifecycle.completed && lifecycle.assistantMessage) || live.assistantMessage || lifecycle.assistantMessage;
  return codexOutcome({ ...lifecycle, assistantMessage }, statusDetail);
}
