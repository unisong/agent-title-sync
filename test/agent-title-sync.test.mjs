import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import {
  parseTitlePrefix,
  composeTitle,
  sanitizeCoreTitle,
  needsChineseRetitle,
  extractFallbackCoreTitle,
  heuristicInferFinalState,
} from '../src/title-utils.mjs';
import { buildConversationArc } from '../src/llm.mjs';
import { decompressZstdFrames, parseDshSessionFile, writeTitle as writeDshTitle, dshActivity, readActivity as readDshActivity } from '../src/adapters/dsh.mjs';
import { parseClaudeTranscript, readActivity as readClaudeActivity } from '../src/adapters/claude.mjs';
import { parseRollout as parseCodexRollout } from '../src/adapters/codex.mjs';
import { getHooksStatus, installHooks, uninstallHooks } from '../src/hooks-installer.mjs';
import { defaultConfig, SUPPORTED_AGENTS } from '../src/config.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

test('parseTitlePrefix & composeTitle handle emoji and bracket styles idempotently', () => {
  const cfgEmoji = { ...defaultConfig(), prefixStyle: 'emoji' };
  const cfgBracket = { ...defaultConfig(), prefixStyle: 'bracket', prefixes: undefined };

  assert.deepEqual(parseTitlePrefix('✅ 修复登录超时'), { status: 'done', coreTitle: '修复登录超时' });
  assert.deepEqual(parseTitlePrefix('⏳ ⏸️ 双重前缀测试'), { status: 'running', coreTitle: '双重前缀测试' });
  assert.deepEqual(parseTitlePrefix('[待确认] 确认部署方案'), { status: 'waiting', coreTitle: '确认部署方案' });

  assert.equal(composeTitle('running', '排查数据库连接池', cfgEmoji), '⏳ 排查数据库连接池');
  assert.equal(composeTitle('done', '排查数据库连接池', cfgBracket), '[已完成] 排查数据库连接池');
  assert.equal(composeTitle('none', '无前缀标题', cfgEmoji), '无前缀标题');
});

test('sanitizeCoreTitle counts visible characters without chopping tech names mid-word', () => {
  const mixed = '开发Magpie接入Pi-Desktop插件';
  const result = sanitizeCoreTitle(mixed, 22);
  assert.equal(result, mixed);

  const longTitle = '这是一个非常非常长的测试标题用于验证超过字数上限时的安全截断逻辑';
  const clipped = sanitizeCoreTitle(longTitle, 16);
  assert.equal(Array.from(clipped).length, 16);

  // Balanced 《...》 book titles must stay intact
  assert.equal(sanitizeCoreTitle('《恶龙替你带孩子》开篇创作', 22), '《恶龙替你带孩子》开篇创作');
  // Unmatched leading 《 or 》 must still be stripped cleanly
  assert.equal(sanitizeCoreTitle('》孤立右书名号测试', 22), '孤立右书名号测试');
  assert.equal(sanitizeCoreTitle('【整句外括号】', 22), '整句外括号');

  assert.equal(sanitizeCoreTitle('升级核心框架 Vue 3 与构建脚本优化', 12), '升级核心框架 Vue 3');
  assert.equal(sanitizeCoreTitle('升级核心框架 Vue 3 与构建脚本优化', 10), '升级核心框架 Vue');
  assert.equal(sanitizeCoreTitle('检查 👩‍💻 API 版本', 8), '检查 👩‍💻 API');
  assert.equal(sanitizeCoreTitle('查看固态硬盘健康度SMART指标异常排查', 11), '查看固态硬盘健康度');
});

test('needsChineseRetitle identifies English, raw paths, and clean Chinese titles accurately', () => {
  assert.equal(needsChineseRetitle('Optimizing AI Agent Conversation Titles'), true);
  assert.equal(needsChineseRetitle('# Files mentioned by the user: clip.txt'), true);
  assert.equal(needsChineseRetitle('rustic-island'), true);
  assert.equal(needsChineseRetitle('✅ 修复Next.js水合不匹配报错'), false);
  assert.equal(needsChineseRetitle('部署多Agent中文标题与状态同步'), false);
});

test('extractFallbackCoreTitle strips wrappers, URLs, and polite fillers', () => {
  const raw = '<system-reminder>ctx</system-reminder> 帮我看一下 https://example.com/a/b 登录超时报错问题。后面还有很多补充';
  const core = extractFallbackCoreTitle(raw, 16);
  assert.ok(core.includes('登录超时报错问题'));
  assert.ok(!core.includes('system-reminder'));
  assert.ok(!core.includes('https://'));
});

test('heuristicInferFinalState distinguishes done vs waiting vs error', () => {
  assert.equal(heuristicInferFinalState('已完成全部修改并通过测试。', 'stop'), 'done');
  assert.equal(heuristicInferFinalState('请问你希望优先选择方案 A 还是方案 B？', 'stop'), 'waiting');
  assert.equal(heuristicInferFinalState('任意输出', 'error'), 'error');
  assert.equal(heuristicInferFinalState('Interrupted by user', 'stop'), 'error');
});

test('DSH and Claude parsers extract assistant messages and filter task notifications accurately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-parser-test-'));
  try {
    // DSH assistant/message stores blocks under data.message.content
    const dshFile = path.join(tmpDir, 'session.v4.jsonl.zstd');
    const dshLines = [
      JSON.stringify({ type: 'session', id: 's-dsh', cwd: 'E:/demo' }),
      JSON.stringify({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我分析二进制文件' }] } }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 2,
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'thinking...' },
              { type: 'text', text: '分析已完成，结果如下。' },
            ],
          },
        },
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(dshFile, zlib.zstdCompressSync(Buffer.from(dshLines, 'utf8')));
    const dshParsed = parseDshSessionFile(dshFile);
    assert.deepEqual(dshParsed.userMessages, ['帮我分析二进制文件']);
    assert.equal(dshParsed.lastAssistant, '分析已完成，结果如下。');

    // Claude parser must skip <task-notification> entries
    const ccFile = path.join(tmpDir, 'cc.jsonl');
    const ccLines = [
      JSON.stringify({ type: 'user', sessionId: 's-cc', message: { content: '帮我优化小说工作流' } }),
      JSON.stringify({ type: 'user', sessionId: 's-cc', message: { content: '<task-notification><task-id>abc</task-id></task-notification>' } }),
      JSON.stringify({ type: 'assistant', sessionId: 's-cc', message: { content: [{ type: 'text', text: '已优化完毕。' }] } }),
    ].join('\n') + '\n';
    fs.writeFileSync(ccFile, ccLines, 'utf8');
    const ccParsed = parseClaudeTranscript(ccFile, { fullScan: true });
    assert.deepEqual(ccParsed.userMessages, ['帮我优化小说工作流']);
    assert.equal(ccParsed.lastAssistant, '已优化完毕。');

    // Codex multi-frame .zstd rollout must decompress all concatenated frames
    const codexZst = path.join(tmpDir, 'rollout-multi.jsonl.zstd');
    const f1 = zlib.zstdCompressSync(
      Buffer.from(JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '排查生产接口超时' } }) + '\n', 'utf8'),
    );
    const f2 = zlib.zstdCompressSync(
      Buffer.from(JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: '已完成连接池优化。' } }) + '\n', 'utf8'),
    );
    fs.writeFileSync(codexZst, Buffer.concat([f1, f2]));
    const codexParsed = parseCodexRollout(codexZst);
    assert.deepEqual(codexParsed.userMessages, ['排查生产接口超时']);
    assert.equal(codexParsed.lastAssistant, '已完成连接池优化。');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Claude activity follows the latest main turn, completed plans and unresolved tools, even across chunks', context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-claude-progress-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const transcriptPath = path.join(directory, 'session.jsonl');
  const read = () => readClaudeActivity('session', { transcriptPath });
  const start = Date.now() - 5000;
  const append = (offset, type, content, extra = {}) => fs.appendFileSync(transcriptPath, JSON.stringify({
    sessionId: 'session', timestamp: new Date(start + offset).toISOString(), type, message: { content }, ...extra,
  }) + '\n');
  append(0, 'user', 'private request');
  append(1, 'assistant', [{ type: 'tool_use', name: 'TodoWrite', id: 'plan', input: {
    todos: [{ status: 'completed', content: 'private task' }, { status: 'in_progress' }],
  } }]);
  assert.equal(read().progress.total, undefined);
  append(2, 'user', [{ type: 'tool_result', tool_use_id: 'plan', content: 'private result' }]);
  append(3, 'assistant', [
    { type: 'tool_use', name: 'Bash', id: 'test', input: { command: 'npm test -- private-file' } },
    { type: 'tool_use', name: 'AskUserQuestion', id: 'confirm' },
  ]);
  append(4, 'assistant', [{ type: 'text', text: 'private'.repeat(160000) }]);
  append(5, 'system', '', { subtype: 'turn_duration', isSidechain: true });
  append(6, 'custom-title', '', { customTitle: 'private heading' });
  const snapshot = read();
  assert.equal(snapshot.at, start);
  assert.deepEqual(snapshot.progress, { phase: 'test', inFlight: true, waiting: 'waiting', activityAt: start + 4,
    step: '模型输出', completed: 1, total: 2 });
  assert.doesNotMatch(JSON.stringify(snapshot), /private|npm/);
  assert.equal(parseClaudeTranscript(transcriptPath).rawTitle, 'private heading');
  append(7, 'user', [{ type: 'tool_result', tool_use_id: 'confirm' }]);
  assert.equal(read().progress.waiting, undefined);
  assert.equal(read().progress.inFlight, true);
  append(8, 'user', [{ type: 'tool_result', tool_use_id: 'test' }]);
  assert.equal(read().progress.inFlight, false);
  append(9, 'system', '', { subtype: 'turn_duration' });
  assert.equal(read().event, 'stop');
  append(10, 'user', 'another request');
  assert.deepEqual(read().progress, { phase: '', step: '收到任务', inFlight: false, activityAt: start + 10 });
  append(11, 'user', '[Request interrupted by user]');
  assert.equal(read().interrupted, true);
  append(12, 'user', 'background work');
  append(13, 'assistant', [{ type: 'tool_use', name: 'Bash', id: 'background', input: { command: 'npm test' } }]);
  append(14, 'user', [{ type: 'tool_result', tool_use_id: 'background' }], { toolUseResult: { backgroundTaskId: 'code-check' } });
  assert.equal(read().progress.inFlight, true);
  append(15, 'user', '<task-notification><task-id>unrelated</task-id><status>completed</status></task-notification>');
  assert.equal(read().progress.inFlight, true);
  append(16, 'user', '<task-notification><task-id>code-check</task-id><status>completed</status></task-notification>');
  assert.equal(read().progress.inFlight, false);
  assert.equal(readClaudeActivity('other', { transcriptPath }), undefined);
});

test('DSH activity matches logs and disk, respects parallel work and authorizations and clears on a new turn', context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-dsh-progress-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const transcriptPath = path.join(directory, 'session.v4.jsonl.zstd');
  const start = Date.now() - 5000;
  const events = [{ type: 'session', id: 'session' }];
  const append = (type, data) => events.push({ type, time: start + events.length, data });
  assert.equal(dshActivity(events), undefined);
  append('turn/start', { turn: 2 });
  append('todo/write', { todos: [{ status: 'completed', content: 'private task' }, { status: 'pending' }] });
  append('tool/call', { callId: 'run', name: 'pwsh', arguments: JSON.stringify({ command: 'npm test -- private-file' }) });
  append('job/registered', { jobId: 'parallel' });
  append('approval/asked', { id: 'approval' });
  append('session/title', { title: 'private heading' });
  append('tool/result', { turn: 1, message: { toolCallId: 'run' } });
  const activity = dshActivity(events);
  assert.deepEqual(activity, { event: 'start', at: start + 1, progress: { phase: 'test', step: '请求授权', completed: 1,
    total: 2, inFlight: true, activityAt: start + 5, waiting: 'permission' } });
  fs.writeFileSync(transcriptPath, zlib.zstdCompressSync(Buffer.from(events.map(event => JSON.stringify(event)).join('\n'))));
  assert.deepEqual(readDshActivity('session', { transcriptPath }), activity);
  assert.equal(readDshActivity('different', { transcriptPath }), undefined);
  assert.equal(parseDshSessionFile(transcriptPath).activity, undefined);
  append('approval/decided', { id: 'approval' });
  append('tool/result', { message: { toolCallId: 'run' } });
  assert.equal(dshActivity(events).progress.waiting, undefined);
  assert.equal(dshActivity(events).progress.inFlight, true);
  append('job/settled', { jobId: 'parallel' });
  assert.equal(dshActivity(events).progress.inFlight, false);
  append('todo/write', { todos: [] });
  assert.equal(dshActivity(events).progress.total, undefined);
  append('turn/end', { reason: { kind: 'aborted' } });
  assert.equal(dshActivity(events).interrupted, true);
  append('turn/start', { turn: 3 });
  append('tool/call', { name: 'ask_user_question', callId: 'ask' });
  assert.equal(dshActivity(events).progress.waiting, 'waiting');
  assert.equal(dshActivity(events).progress.phase, '');
  append('turn/end', { reason: { kind: 'completed' } });
  assert.equal(dshActivity(events).event, 'stop');
  assert.equal(dshActivity(events).progress.inFlight, false);
});

test('DSH live callbacks preserve locked text through detailed progress, approval, resume and completion', context => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-dsh-live-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  async function exercise() {
    const { default: assert } = await import('node:assert/strict');
    const { default: path } = await import('node:path');
    const { parseTitlePrefix } = await import('./src/title-utils.mjs');
    const { DATA_DIR, saveConfig, updateConfig, getSessionRecord, listTitleHistory, getPreferenceStats } = await import('./src/config.mjs');
    const { PROGRESS_INTERVAL } = await import('./src/progress.mjs');
    const { apply } = await import('./dsh-plugin/index.mjs');
    assert.equal(path.dirname(DATA_DIR), process.env.USERPROFILE);
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new Error('Unexpected model call'); };
    saveConfig({ agents: { dsh: { progressMode: 'detailed' } }, learnPreferences: true,
      llm: { enabled: true, baseUrl: 'https://mock.invalid', apiKey: '' } });
    const log = [];
    let logReads = 0;
    const session = { id: 'live-test', get log() { logReads++; return log; } };
    const sessions = new Map([[session.id, session]]);
    const core = '【Atlas】  v2.3 联调！';
    let title = core;
    let callback;
    let now = Date.now();
    Date.now = () => now;
    apply({
      sessions,
      sessionTitle: {
        get: () => ({ title, source: { kind: 'user' } }),
        rename: (target, next) => { assert.equal(target, session); title = next; },
      },
      on(name, listener) { assert.equal(name, 'session/event'); callback = listener; },
    });
    const record = () => getSessionRecord('dsh', session.id);
    const history = () => listTitleHistory('dsh', session.id);
    const emit = (type, data) => {
      const event = { seq: log.length, time: now, type, data };
      log.push(event);
      callback(session, event);
    };
    emit('turn/start', { turn: 1 });
    emit('user/message', { source: { kind: 'user' }, content: '执行集成测试' });
    assert.equal(title, '⏳ ' + core);
    assert.equal(record().locked, true);
    emit('todo/write', { todos: [{ status: 'completed' }, { status: 'in_progress' }] });
    now += PROGRESS_INTERVAL + 1;
    emit('tool/call', { name: 'pwsh', callId: 'call', arguments: JSON.stringify({ command: 'npm test' }) });
    assert.equal(title, '🧪 测试中 1/2 ' + core);
    emit('approval/asked', { id: 'permission' });
    assert.equal(title, '🔐 ' + core);
    assert.equal(record().statusDetail, 'permission');
    emit('approval/decided', { id: 'permission' });
    assert.equal(title, '🧪 测试中 1/2 ' + core);
    assert.equal(record().waitingForTool, false);
    updateConfig({ agents: { dsh: { progressMode: 'basic' } }, llm: { maxTitleChars: 8 } });
    emit('tool/result', { message: { toolCallId: 'call' } });
    assert.equal(title, '⏳ ' + core);
    assert.equal(record().progress, undefined);
    const readsBefore = logReads;
    emit('tool/call', { name: 'read', callId: 'read-file' });
    emit('tool/result', { message: { toolCallId: 'read-file' } });
    assert.equal(logReads, readsBefore);
    emit('tool/call', { name: 'ask_user_question', callId: 'ask' });
    assert.equal(title, '⏸️ ' + core);
    emit('tool/result', { message: { toolCallId: 'ask' } });
    assert.equal(title, '⏳ ' + core);
    emit('assistant/message', { message: { content: '测试通过' } });
    emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
    assert.equal(title, '✅ ' + core);
    assert.equal(record().status, 'done');
    assert.equal(record().locked, true);
    assert.equal(record().coreTitle, core);
    assert.equal(record().progress, undefined);
    assert.equal(calls, 0);
    assert.deepEqual(history().map(entry => [entry.source, entry.coreTitle]), [['lock', core], ['manual', core]]);
    title = '用户改名  ' + '长'.repeat(28);
    emit('user/message', { source: { kind: 'user' }, content: '继续执行测试' });
    assert.equal(history()[0].source, 'external');
    assert.equal(history()[0].coreTitle, title);
    assert.equal(record().locked, true);
    assert.equal(calls, 0);
    updateConfig({ llm: { maxTitleChars: 60 } });
    globalThis.fetch = async () => {
      calls++;
      const content = JSON.stringify({ title: '集成测试', state: 'done', keepTitle: false });
      return Response.json({ choices: [{ message: { content } }] });
    };
    title = '';
    log.length = 0;
    sessions.clear();
    session.id = 'live-approval';
    sessions.set(session.id, session);
    emit('turn/start', { turn: 1 });
    emit('user/message', { source: { kind: 'user' }, content: '运行集成测试' });
    emit('approval/asked', { id: 'approve' });
    assert.equal(record().statusDetail, 'permission');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.equal(title, '🔐 集成测试');
    assert.equal(record().statusDetail, 'permission');
    emit('approval/decided', { id: 'approve' });
    assert.equal(title, '⏳ 集成测试');
    assert.equal(history()[0].source, 'model');
    assert.equal(history().length, 2);
    session.header = { cwd: 'C:/Work/Atlas/sub' };
    let sent;
    const summaries = { short: '查超时', standard: '修复请求超时', detailed: '修复请求超时和断线重试' };
    globalThis.fetch = async (url, options) => {
      sent = options.body;
      const content = JSON.stringify({ keyword: 'Atlas', summaries, state: 'done', keepTitle: false });
      return Response.json({ choices: [{ message: { content } }] });
    };
    for (const alias of ['本机简称', '超过字节限制'.repeat(5)]) {
      updateConfig({ titleStyle: 'keywords', projectAliases: [{ project: 'c:/work/atlas', alias }] });
      sessions.clear();
      log.length = 0;
      title = '';
      session.id = 'alias-' + alias.length;
      sessions.set(session.id, session);
      emit('user/message', { source: { kind: 'user' }, content: '修复 Atlas 超时' });
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(!sent.includes(alias) && !sent.includes('C:/Work'));
      const label = alias === '本机简称' ? alias : 'Atlas';
      assert.equal(title, '⏳ ' + label + ' • ' + summaries.standard);
      for (const [level, summary] of Object.entries(summaries)) assert.equal(record().titles[level], 'Atlas • ' + summary);
      assert.equal(history()[0].coreTitle, label + ' • ' + summaries.standard);
      sent = '';
      emit('user/message', { source: { kind: 'user' }, content: '继续排查连接池' });
      emit('user/message', { source: { kind: 'user' }, content: '再检查一次' });
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(sent.includes('Atlas • ' + summaries.standard));
      assert.ok(!sent.includes(alias));
      assert.equal(history().length, 2);
    }
    assert.equal(getPreferenceStats().samples, 0);

    const modernEvents = [];
    const modernReads = [];
    const modernTitle = new Map();
    const modernSessions = new Map();
    let modernCallback;
    let callbackDepth = 0;
    let reentryErrors = 0;
    function dispatchModern(session, event) {
      modernEvents.push({ ...event, sessionId: session.id });
      callbackDepth++;
      try { modernCallback(session, event); } finally { callbackDepth--; }
    }
    const modernSession = (id, delegationDepth = 0) => ({
      id,
      header: { cwd: 'C:/Work/Atlas', delegationDepth },
      readEvents: async (from, end) => {
        modernReads.push([from, end]);
        return modernEvents.filter(event => event.sessionId === id).slice(from, end);
      },
      append: (type, data) => {
        if (callbackDepth) {
          reentryErrors++;
          throw new Error('session append cannot re-enter session/event publication');
        }
        const event = { seq: modernEvents.filter(row => row.sessionId === id).length, time: now, type, data };
        if (type === 'session/title') modernTitle.set(id, { title: data.title, source: data.source });
        dispatchModern(modernSessions.get(id), event);
        return event;
      },
    });
    const modernCtx = {
      sessions: modernSessions,
      sessionTitle: {
        config: { maxTitleBytes: 80 },
        get: session => modernTitle.get(session.id),
        rename: (session, next) => {
          if (callbackDepth) {
            reentryErrors++;
            throw new Error('session/title cannot re-enter session/event publication');
          }
          return session.append('session/title', { title: next, messageSeqs: [], source: { kind: 'user' } });
        },
      },
      on(name, listener) { assert.equal(name, 'session/event'); modernCallback = listener; },
    };
    updateConfig({ titleStyle: 'keywords', projectAliases: [] });
    const modernSummaries = { short: '查超时', standard: '修复连接超时', detailed: '修复连接超时并补充重试' };
    globalThis.fetch = async () => {
      calls++;
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        keyword: 'Atlas', summaries: modernSummaries, state: 'done', keepTitle: false,
      }) } }] });
    };
    apply(modernCtx);
    const appendModern = (session, type, data) => dispatchModern(session, {
      seq: modernEvents.filter(event => event.sessionId === session.id).length, time: now, type, data,
    });
    const mainSession = modernSession('live-sdk');
    modernSessions.set(mainSession.id, mainSession);
    assert.equal('log' in mainSession, false);
    appendModern(mainSession, 'turn/start', { turn: 1 });
    appendModern(mainSession, 'user/message', { source: { kind: 'user' }, content: '修复 Atlas 连接超时' });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(modernTitle.has(mainSession.id) && getSessionRecord('dsh', mainSession.id)?.titles);
    assert.equal(parseTitlePrefix(modernTitle.get(mainSession.id).title).coreTitle, 'Atlas • 修复连接超时');
    appendModern(mainSession, 'assistant/message', { message: { content: '连接超时已修复并通过测试。' } });
    appendModern(mainSession, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(parseTitlePrefix(modernTitle.get(mainSession.id).title).status, 'done');
    assert.equal(getSessionRecord('dsh', mainSession.id).status, 'done');
    assert.equal(reentryErrors, 0);

    const protectedCore = '用户自定义任务名称';
    modernCtx.sessionTitle.rename(mainSession, '⏸️ ' + protectedCore);
    const callsBeforeManualEdit = calls;
    const turnStart = modernEvents.length;
    appendModern(mainSession, 'turn/start', { turn: 2 });
    appendModern(mainSession, 'user/message', { source: { kind: 'user' }, content: '继续执行' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(getSessionRecord('dsh', mainSession.id)?.turnCount, 2);
    assert.equal(parseTitlePrefix(modernTitle.get(mainSession.id).title).coreTitle, protectedCore);
    assert.equal(calls, callsBeforeManualEdit);
    updateConfig({ agents: { dsh: { progressMode: 'basic' } } });
    const basicReads = modernReads.length;
    appendModern(mainSession, 'tool/call', { callId: 'read', name: 'read' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(modernReads.length, basicReads);
    appendModern(mainSession, 'approval/asked', { id: 'permission' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(modernReads.at(-1)[0], turnStart);
    assert.equal(getSessionRecord('dsh', mainSession.id)?.statusDetail, 'permission');

    const childSession = modernSession('live-sdk-child', 1);
    modernSessions.set(childSession.id, childSession);
    const childTitle = { title: '子任务初始标题', source: { kind: 'fallback' } };
    modernTitle.set(childSession.id, childTitle);
    const callsBeforeChild = calls;
    appendModern(childSession, 'user/message', { source: { kind: 'user' }, content: '更新子任务标题' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(modernTitle.get(childSession.id), childTitle);
    assert.equal(getSessionRecord('dsh', childSession.id), null);
    assert.equal(calls, callsBeforeChild);
  }
  execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '--eval', `await (${exercise.toString()})()`], {
    cwd: REPO_ROOT, env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 15000, windowsHide: true,
  });
});

test('buildConversationArc always preserves Turn 1 root goal alongside middle samples and latest turn', () => {
  const turns = [
    '第1轮：统一管理本地多Agent会话标题与状态',
    '第2轮：为什么不动已有钩子？',
    '第3轮：如何接入MCP与Web界面？',
    '第4轮：开始构建并挂载5个Agent',
    '第5轮：顺便问下Node版本需要升级吗？',
    '第6轮：不要只总结最后一轮',
  ];
  const arc = buildConversationArc(turns);
  assert.equal(arc.totalTurns, 6);
  assert.ok(arc.root.startsWith('第1轮'));
  assert.ok(arc.latest.startsWith('第6轮'));
  assert.equal(arc.middle.length, 4);
});

test('decompressZstdFrames round-trips concatenated multi-frame Zstd streams', () => {
  const frame1 = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"s1"}\n', 'utf8'));
  const frame2 = zlib.zstdCompressSync(Buffer.from('{"type":"session/title","seq":1,"data":{"title":"✅ 测试标题"}}\n', 'utf8'));
  const combined = Buffer.concat([frame1, frame2]);
  const text = decompressZstdFrames(combined);
  const lines = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].data.title, '✅ 测试标题');
});

test('DSH enforces the automatic UTF-8 limit while preserving explicit edits and rollback', async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-dsh-'));
  const transcriptPath = path.join(directory, 'session.v4.jsonl.zstd');
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(transcriptPath, zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"dsh"}\n')));
  const bounded = '⏳ ' + '测'.repeat(25) + 'A';
  const original = bounded + 'B';
  assert.equal(Buffer.byteLength(bounded), 80);
  assert.ok((await writeDshTitle('dsh', bounded, { transcriptPath })).ok);
  assert.match((await writeDshTitle('dsh', original, { transcriptPath })).error, /80 字节/);
  assert.equal(parseDshSessionFile(transcriptPath).rawTitle, bounded);
  assert.ok((await writeDshTitle('dsh', original, { transcriptPath, manual: true })).ok);
  assert.equal(parseDshSessionFile(transcriptPath).rawTitle, original);
  const restore = { transcriptPath, restore: true, expectedTitle: original };
  assert.ok((await writeDshTitle('dsh', original + 'C', restore)).ok);
  assert.equal(parseDshSessionFile(transcriptPath).rawTitle, original + 'C');
  assert.ok((await writeDshTitle('dsh', original, restore)).titleChanged);
});

test('DSH listing invalidates a cached title after a write in the same process', context => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-dsh-list-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const directory = path.join(home, '.dsh', 'sessions', 'ws', 'sample');
  fs.mkdirSync(directory, { recursive: true });
  const records = [{ type: 'session', id: 'sample', origin: 'side', parentSession: 'root' }, { type: 'pad', data: Array.from({ length: 512 }, (_, index) => index) },
    { type: 'session/title', data: { title: 'FIRST', source: { kind: 'user' } } }];
  fs.writeFileSync(path.join(directory, 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(Buffer.from(records.map(record => JSON.stringify(record)).join('\n') + '\n')));
  const child = path.join(directory, '..', 'child');
  fs.mkdirSync(child);
  records[0] = { type: 'session', id: 'child', origin: 'subagent' };
  fs.writeFileSync(path.join(child, 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(Buffer.from(records.map(record => JSON.stringify(record)).join('\n') + '\n')));
  execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import zlib from 'node:zlib';
    import { listSessions, readContext, writeTitle } from ${JSON.stringify(new URL('../src/adapters/dsh.mjs', import.meta.url).href)};
    const [first] = await listSessions({ limit: 1 });
    assert.equal(first.id, 'sample');
    assert.equal((await listSessions({ includeInternal: true, limit: 0 })).length, 2);
    assert.equal((await readContext('child')).internal, true);
    assert.equal((await writeTitle('child', 'CHANGE')).ok, false);
    assert.equal((await writeTitle('wrong', 'CHANGE', first)).ok, false);
    assert.equal(first.title, 'FIRST');
    assert.deepEqual(await listSessions(), [first]);
    assert.ok(!('userMessages' in first || 'lastAssistant' in first));
    const event = { type: 'session/title', data: { title: 'EXTERNAL', source: { kind: 'user' } } };
    fs.appendFileSync(first.transcriptPath, zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\\n')));
    assert.equal((await listSessions())[0].title, 'EXTERNAL');
    assert.ok((await writeTitle(first.id, 'SECOND', { ...first, expectedTitle: 'EXTERNAL' })).ok);
    assert.equal((await listSessions())[0].title, 'SECOND');
    fs.appendFileSync(first.transcriptPath, zlib.zstdCompressSync(Buffer.from('{"type":"turn/start"}\\n')));
    assert.equal((await readContext(first.id)).runState, 'RUN_STATE_RUNNING');
    assert.equal((await writeTitle(first.id, 'THIRD')).ok, false);
  `], { env: { ...process.env, USERPROFILE: home, HOME: home }, timeout: 10000, windowsHide: true });
});

test('Gemini does not replace a conversation updated while preparing a title', async context => {
  const { writeTitle } = await import('../src/adapters/gemini.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-gemini-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const transcriptPath = path.join(directory, 'session.json');
  const chat = { sessionId: 'gemini', title: 'original', messages: [] };
  fs.writeFileSync(transcriptPath, JSON.stringify(chat));
  const write = fs.writeFileSync;
  context.mock.method(fs, 'writeFileSync', (file, ...args) => {
    write(file, ...args);
    if (String(file).startsWith(transcriptPath + '.')) {
      chat.messages.push({ type: 'user', content: 'new message' });
      write(transcriptPath, JSON.stringify(chat));
    }
  });
  assert.equal((await writeTitle('gemini', 'new title', { transcriptPath, expectedTitle: 'original' })).titleChanged, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(transcriptPath, 'utf8')), chat);
  assert.deepEqual(fs.readdirSync(directory), ['session.json']);
});

test('README screenshots are PNGs and the architecture SVG contains no scripts or unescaped entities', () => {
  const assets = path.join(REPO_ROOT, 'assets');
  for (const name of ['console-sessions.png', 'console-settings.png']) {
    const image = fs.readFileSync(path.join(assets, name));
    assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', name);
  }
  const content = fs.readFileSync(path.join(assets, 'architecture.svg'), 'utf8').trim();
  assert.ok(content.startsWith('<svg ') && content.endsWith('</svg>'));
  assert.doesNotMatch(content, /<script[\s>]/i);
  assert.doesNotMatch(content, /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/g);
});

test('surgical hooks installer installs & uninstalls across all 8 agents without disturbing pre-existing hooks', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-hooks-test-'));
  try {
    // Seed mock configs for all 8 agents containing pre-existing third-party hooks/settings
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'existing-third-party-hook' }] }],
        },
      }),
    );

    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.codex', 'hooks.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'existing-codex-hook' }] }],
        },
      }),
    );

    fs.mkdirSync(path.join(tmpHome, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.gemini', 'config', 'hooks.json'),
      JSON.stringify({
        'existing-plugin': { enabled: true, Stop: [{ type: 'command', command: 'keep-me' }] },
      }),
    );
    fs.writeFileSync(
      path.join(tmpHome, '.gemini', 'settings.json'),
      JSON.stringify({ mcpServers: { demo: { command: 'echo' } } }),
    );

    fs.mkdirSync(path.join(tmpHome, '.config', 'opencode'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.cursor'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.cursor', 'hooks.json'),
      JSON.stringify({ version: 1, hooks: { stop: [{ command: 'existing-cursor-hook' }] } }),
    );

    fs.mkdirSync(path.join(tmpHome, '.dsh', 'profiles', 'desktop'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
      '- id: existing-plugin\n  name: demo\n',
    );

    fs.mkdirSync(path.join(tmpHome, '.workbuddy'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.workbuddy', 'settings.json'), JSON.stringify({ enabledPlugins: { a: true } }));

    const opts = { homeDir: tmpHome, runnerShim: '/mock/User Name/.agent-title-sync/run.mjs', skipBackup: true };

    // Install all 8 agents
    installHooks('all', opts);
    const afterInstall = getHooksStatus('all', opts);
    for (const ag of SUPPORTED_AGENTS) {
      assert.equal(afterInstall[ag].status, 'installed', `Expected ${ag} installed, got ${afterInstall[ag].status}`);
    }

    // Verify pre-existing hooks survived untouched and shim path with spaces is properly quoted
    const claudeAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
    assert.ok(JSON.stringify(claudeAfter.hooks.Stop).includes('existing-third-party-hook'));
    assert.ok(
      claudeAfter.hooks.Stop.some((g) => g.hooks?.some((h) => h.command?.includes('"/mock/User Name/.agent-title-sync/run.mjs"'))),
    );

    const codexPath = path.join(tmpHome, '.codex', 'hooks.json');
    const codexAfter = JSON.parse(fs.readFileSync(codexPath, 'utf8'));
    const stopCommand = codexAfter.hooks.Stop[1].hooks[0].command;
    if (process.platform === 'win32') {
      assert.match(stopCommand, /^& '.+' --no-warnings '\/mock\/User Name\/\.agent-title-sync\/run\.mjs' hook codex Stop$/);
      codexAfter.hooks.Stop[1].hooks[0].command = '"node.exe" --no-warnings "/mock/.agent-title-sync/run.mjs" hook codex Stop';
    }
    codexAfter.hooks.Stop.push({ hooks: [{ type: 'command', command: 'another-codex-hook' }] });
    fs.writeFileSync(codexPath, JSON.stringify(codexAfter));
    if (process.platform === 'win32') assert.equal(getHooksStatus('codex', opts).codex.status, 'error');
    installHooks('codex', opts);
    const repaired = JSON.parse(fs.readFileSync(codexPath, 'utf8'));
    assert.deepEqual(repaired.hooks.Stop.map(group => group.hooks[0].command), [
      'existing-codex-hook', stopCommand, 'another-codex-hook',
    ]);

    const agyAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'config', 'hooks.json'), 'utf8'));
    assert.ok(agyAfter['existing-plugin']);
    assert.ok(agyAfter['agent-title-sync']);

    const gemAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'settings.json'), 'utf8'));
    assert.deepEqual(gemAfter.mcpServers, { demo: { command: 'echo' } });

    const cursorAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.cursor', 'hooks.json'), 'utf8'));
    assert.ok(JSON.stringify(cursorAfter.hooks.stop).includes('existing-cursor-hook'));

    // Uninstall all 8 agents cleanly
    uninstallHooks('all', opts);
    const afterUninstall = getHooksStatus('all', opts);
    for (const ag of SUPPORTED_AGENTS) {
      assert.equal(afterUninstall[ag].status, 'not_installed', `Expected ${ag} not_installed, got ${afterUninstall[ag].status}`);
    }

    // Verify pre-existing hooks STILL intact after uninstall
    const claudeFinal = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
    assert.equal(claudeFinal.hooks.Stop.length, 1);
    assert.equal(claudeFinal.hooks.Stop[0].hooks[0].command, 'existing-third-party-hook');

    const dshFinal = fs.readFileSync(path.join(tmpHome, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8');
    assert.ok(dshFinal.includes('id: existing-plugin'));
    assert.ok(!dshFinal.includes('agent-title-sync'));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
