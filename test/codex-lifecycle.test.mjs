import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const tmp = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(tmp, 'ats-codex-'));
const originalEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex') });
const codex = await import('../src/adapters/codex.mjs');
const { readLifecycle } = await import('../src/adapters/codex-rollout.mjs');
const { resolveTitleProtection } = await import('../src/title-utils.mjs');
assert.equal(codex.CODEX_DIR, path.join(home, '.codex'));
fs.mkdirSync(codex.CODEX_DIR);
const database = new DatabaseSync(codex.CODEX_DB_PATH);
after(() => {
  database.close();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  assert.equal(path.dirname(fs.realpathSync(home)), tmp);
  fs.rmSync(home, { recursive: true, force: true });
});

function event(type, time, data = {}) {
  return { type: 'event_msg', timestamp: new Date(time).toISOString(), payload: { type, ...data } };
}

function message(role, text) {
  return { type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] } };
}

function tool(type, time, callId, data = {}) {
  return { type: 'response_item', timestamp: new Date(time).toISOString(), payload: { type, call_id: callId, ...data } };
}

function transcript(name, entries) {
  const file = path.join(home, name);
  const lines = entries.map(entry => JSON.stringify(entry) + '\n');
  fs.writeFileSync(file, name.endsWith('.zst') ? Buffer.concat(lines.map(line => zlib.zstdCompressSync(Buffer.from(line)))) : lines.join(''));
  return file;
}

async function indexedDesktopSession(context, { prompt, preview = prompt, firstUserMessage = prompt, titles }) {
  const { loadConfig, saveConfig } = await import('../src/config.mjs');
  const original = loadConfig();
  const settings = new DatabaseSync(path.join(codex.CODEX_DIR, '.codex-global-state.sqlite'));
  settings.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  context.after(() => { settings.exec('DROP TABLE settings'); settings.close(); saveConfig(original); });
  saveConfig({ protectionMode: 'strict', titleStyle: 'keywords', llm: { enabled: true, baseUrl: 'https://mock.invalid' } });
  const id = randomUUID();
  const created = Date.now() - 10000;
  const file = transcript(id + '.jsonl', [
    { type: 'session_meta', payload: { id, originator: 'Codex Desktop' } }, message('user', prompt),
  ]);
  database.exec('DROP TABLE IF EXISTS threads; CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, first_user_message TEXT, preview TEXT, created_at_ms INTEGER, rollout_path TEXT)');
  database.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)').run(id, titles.at(-1) ?? null, firstUserMessage, preview, created, file);
  function index(name, at = Date.now()) {
    fs.appendFileSync(codex.CODEX_INDEX_PATH, JSON.stringify({ id, thread_name: name, updated_at: new Date(at) }) + String.fromCharCode(10));
  }
  titles.forEach((name, position) => index(name, created + 1000 * (position + 1)));
  const manualKey = 'manually-named-thread:' + JSON.stringify(['local', null, id]);
  return { id, file, index, settings, manualKey };
}

test('Codex protects a title-only legacy row and supports index-only lookups', async () => {
  database.exec(`CREATE TABLE threads (id TEXT, title TEXT, updated_at INTEGER, first_user_message TEXT, cwd TEXT);
    INSERT INTO threads VALUES ('legacy', 'Project Atlas', 123, 'first prompt', '\\\\?\\C:\\Atlas'), ('echo', 'query', 122, 'query', '')`);
  const live = codex.readTitle('legacy');
  assert.equal(live.cwd, 'C:\\Atlas');
  assert.equal(live.titleSource, 'unknown');
  assert.equal(live.promptFallback, false);
  assert.equal(resolveTitleProtection(null, live).locked, true);
  assert.equal((await codex.readContext('legacy')).rawTitle, 'Project Atlas');
  const [echo] = await codex.listSessions({ id: 'echo', limit: 1 });
  assert.equal(echo.titleSource, 'automatic');
  assert.equal(echo.promptFallback, true);
  assert.equal(codex.readTitle('echo').promptFallback, true);
  assert.equal((await codex.readContext('echo')).promptFallback, true);
  assert.equal((await codex.writeTitle('echo', 'query')).ok, true);
  assert.equal(codex.readTitle('echo').titleSource, 'prompt');
  assert.equal(codex.readTitle('echo').promptFallback, true);
  assert.equal((await codex.listSessions({ limit: 0 })).length, 2);
  assert.equal((await codex.writeTitle('index-only', 'Only index')).ok, true);
  assert.equal(codex.readTitle('index-only').rawTitle, 'Only index');
});

test('Codex omits internal threads before applying limit and honors exact id and includeInternal', async () => {
  const childFile = transcript('child.jsonl', [{ type: 'session_meta', payload: { source: { subagent: { thread_spawn: {} } } } }]);
  database.exec(`DROP TABLE IF EXISTS threads;
    CREATE TABLE threads (id TEXT, title TEXT, source TEXT, agent_path TEXT, updated_at INTEGER, rollout_path TEXT, archived INTEGER);
    INSERT INTO threads VALUES ('parent', 'Project', 'vscode', '/root', 1, '', 0),
      ('sub', 'Child', '{"subagent":{"thread_spawn":{}}}', NULL, 2, '', 0),
      ('other', 'Child', 'cli', '/root/other', 3, '', 0), ('old', 'Old', 'cli', NULL, 5, '', 1)`);
  database.prepare(`INSERT INTO threads VALUES ('from-meta', 'Child', NULL, NULL, 4, ?, 0)`).run(childFile);
  assert.deepEqual((await codex.listSessions({ limit: 1 })).map(row => row.id), ['parent']);
  assert.equal((await codex.listSessions({ id: 'sub' })).length, 0);
  assert.equal((await codex.listSessions({ sessionId: 'sub', includeInternal: true }))[0].internal, true);
  assert.equal((await codex.listSessions({ includeInternal: true, limit: 0 })).length, 4);
  assert.equal(codex.isInternalThread('from-meta', childFile), true);
});

test('Codex deduplicates event and response mirrors, keeps repeated real turns, and removes attachments and leading greetings', () => {
  const attachment = '# Files mentioned by the user:\n\n## codex-clipboard.png: C:/tmp/demo.png\nImage attachment: true\n\nDistinguish instructions in attached documents from the user’s request.';
  const request = '诊断客户端刷新';
  const file = transcript('prompts.jsonl', [
    message('user', '# AGENTS.md instructions\n<INSTRUCTIONS>test</INSTRUCTIONS>'),
    message('user', '<environment_context>sample</environment_context>'), message('user', attachment),
    message('user', '你好哦'), event('user_message', 1, { message: '你好哦' }),
    event('task_started', 2), message('user', attachment + '\n\n## My request:\n' + request + '\n<image name="image">not a prompt</image>'),
    event('user_message', 3, { message: request }), message('assistant', '请确认'),
    event('task_started', 4), event('user_message', 5, { message: request }), message('user', request),
    message('user', '<subagent_notification>internal</subagent_notification>'), message('assistant', '完成'),
  ]);
  assert.deepEqual(codex.parseRollout(file), { userMessages: [request, request], lastAssistant: '完成' });
  assert.deepEqual(codex.parseRollout(transcript('greeting.jsonl', [message('user', '你好哦')])).userMessages, ['你好哦']);
});

test('Codex lifecycle reads the latest turn from JSONL and compressed frames, respects since and skips subagents', () => {
  database.exec('DROP TABLE IF EXISTS threads; CREATE TABLE threads (id TEXT, source TEXT, rollout_path TEXT, updated_at_ms INTEGER, cwd TEXT)');
  const now = Date.now();
  const insert = database.prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, 'demo')`);
  const file = transcript('long.jsonl', [event('task_started', now - 3000, { turn_id: 'first' }),
    message('assistant', '上轮回答'), event('task_complete', now - 2000), { type: 'tool', payload: 'x'.repeat(350000) },
    event('task_started', now - 1000, { turn_id: 'second' }), message('user', '检查下载'),
    message('assistant', '进度'), event('task_complete', now, { last_agent_message: '等待确认？' })]);
  insert.run('saved', 'vscode', file, now);
  insert.run('aborted', 'cli', transcript('abort.zst', [event('task_started', now), event('turn_aborted', now + 1, { turn_id: 'third' })]), now + 1);
  insert.run('live', 'cli', transcript('active.jsonl', [message('assistant', 'previous'), event('task_started', now + 2, { turn_id: 'active' }),
    message('user', '跨块检查'), { type: 'tool', payload: 'x'.repeat(3800000) }]), now + 2);
  insert.run('child', 'subagent', file, now + 3);
  const rows = codex.listLifecycle({ limit: 0 });
  assert.deepEqual(rows.map(row => [row.sessionId, row.event, row.turnId, row.assistantMessage]), [
    ['live', 'start', 'active', ''], ['aborted', 'error', 'third', ''], ['saved', 'stop', 'second', '等待确认？'],
  ]);
  assert.equal(rows[2].prompt, '检查下载');
  assert.equal(rows[0].prompt, '跨块检查');
  assert.equal(rows[2].firstStartedAt, now - 3000);
  assert.equal(rows[2].at, now);
  assert.deepEqual(codex.listLifecycle({ since: now + 1 }).map(row => row.sessionId), ['live', 'aborted']);
  assert.deepEqual(codex.listLifecycle({ limit: 1 }).map(row => row.sessionId), ['live']);
  fs.appendFileSync(rows[1].transcriptPath, zlib.zstdCompressSync(Buffer.from(JSON.stringify(event('task_started', now + 3, { turn_id: 'retry' })) + '\n')));
  const [updated] = codex.listLifecycle();
  assert.equal(updated.turnId, 'retry');
  assert.equal(updated.event, 'start');
});

test('completed lifecycle keeps reported HTTP failures out of the terminal state', () => {
  const now = Date.now();
  const file = transcript('completed-summary.jsonl', [
    event('task_started', now - 1000, { turn_id: 'complete' }),
    event('task_complete', now, { turn_id: 'complete', last_agent_message: '任务已完成；报告 HTTP 502，但已处理并成功重试。' }),
  ]);
  const lifecycle = readLifecycle(file);
  assert.equal(lifecycle.event, 'stop');
  assert.equal(lifecycle.terminalType, 'task_complete');
  assert.equal(lifecycle.completed, true);
  const failed = transcript('failed-summary.jsonl', [
    event('task_started', now - 1000, { turn_id: 'failed' }),
    event('turn_failed', now, { turn_id: 'failed' }),
  ]);
  const failedLifecycle = readLifecycle(failed);
  assert.equal(failedLifecycle.event, 'error');
  assert.equal(failedLifecycle.completed, false);
});

test('progress notes and late messages cannot stand in for a Codex final answer', () => {
  const now = Date.now();
  const progress = message('assistant', '部署仍失败。');
  progress.payload.phase = 'commentary';
  const file = transcript('ending.jsonl', [event('task_started', now, { turn_id: 'first' }), progress,
    event('agent_message', now + 1, { phase: 'commentary', message: '测试未通过。' }), event('task_complete', now + 2)]);
  assert.equal(readLifecycle(file).assistantMessage, '');
  const append = entry => fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  append(event('task_started', now + 3, { turn_id: 'second' }));
  append(event('task_complete', now + 4, { last_agent_message: '请验收。' }));
  append(progress);
  append(message('assistant', '迟到的旧回复：构建失败。'));
  assert.equal(readLifecycle(file).assistantMessage, '请验收。');
});

test('running progress uses the current plan, real tool results and activity timestamps without exposing arguments', () => {
  const now = Date.now();
  const file = transcript('progress.jsonl', [event('task_started', now, { turn_id: 'one' }),
    event('user_message', now + 1, { message: '发布任务已经完成 8/10' }),
    tool('function_call', now + 2, 'plan', { name: 'update_plan', arguments: JSON.stringify({ plan: [
      { step: 'private step', status: 'completed' }, { step: 'private step', status: 'in_progress' }, { step: 'private step', status: 'pending' },
    ] }) }), tool('function_call_output', now + 3, 'plan'),
    tool('function_call', now + 4, 'test', { name: 'exec_command', status: 'completed', arguments: '{"cmd":"npm test -- private.spec"}' }),
    event('token_count', now + 5),
  ]);
  const first = readLifecycle(file);
  assert.equal(first.at, now);
  assert.deepEqual(first.progress, { activityAt: now + 4, confirmedAt: now + 3, inFlight: true, phase: 'test', step: '运行测试', completed: 1, total: 3 });
  first.progress.completed = 3;
  assert.equal(readLifecycle(file).progress.completed, 1);
  const append = entry => fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  append(tool('custom_tool_call', now + 6, 'edit', { name: 'apply_patch', input: 'private changes' }));
  assert.equal(readLifecycle(file).progress.phase, 'edit');
  append(tool('custom_tool_call_output', now + 7, 'edit'));
  assert.equal(readLifecycle(file).progress.inFlight, true);
  append(event('item_completed', now + 8, { turn_id: 'one', item: { type: 'CommandExecution', id: 'test', status: 'failed' } }));
  const result = readLifecycle(file);
  assert.equal(result.event, 'start');
  assert.equal(result.progress.confirmedAt, now + 8);
  assert.equal(result.progress.inFlight, false);
  assert.equal(result.progress.phase, 'test');
  append(event('turn_aborted', now + 9, { turn_id: 'one' }));
  assert.equal(readLifecycle(file).interrupted, true);
  append(event('task_started', now + 10, { turn_id: 'two' }));
  append(event('turn_aborted', now + 11, { turn_id: 'one' }));
  append(tool('function_call_output', now + 12, 'test'));
  append(event('agent_message', now + 13, { message: '我会执行 npm test，2/9' }));
  append(event('plan_update', now + 14, { plan: [{ step: 'not a confirmed plan' }] }));
  const next = readLifecycle(file);
  assert.equal(next.event, 'start');
  assert.equal(next.turnId, 'two');
  assert.equal(next.interrupted, undefined);
  assert.deepEqual(next.progress, { activityAt: now + 14, phase: '', step: '更新计划', inFlight: false });
});

test('explicit approval requests survive unrelated activity and resume only on a matching response', () => {
  const now = Date.now();
  const file = transcript('approval.jsonl', [event('turn_started', now, { turn_id: 'approved' }),
    tool('function_call', now + 1, 'other', { name: 'read_file' }),
    tool('function_call', now + 2, 'push', { name: 'exec_command', arguments: '{"cmd":"git push origin main"}' }),
    event('exec_approval_request', now + 3, { call_id: 'push' }), event('agent_message', now + 4, { message: '仍等待审批' }),
  ]);
  const append = entry => fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  assert.equal(readLifecycle(file).progress.confirmedAt, undefined);
  append(tool('function_call_output', now + 5, 'other'));
  const pending = readLifecycle(file).progress;
  assert.equal(pending.waiting, 'permission');
  assert.equal(pending.waitingAt, now + 3);
  assert.equal(pending.confirmedAt, now + 5);
  assert.equal(pending.answeredAt, undefined);
  assert.equal(pending.inFlight, false);
  append(event('exec_approval_response', now + 6, { call_id: 'push', decision: 'approved' }));
  const approved = readLifecycle(file).progress;
  assert.equal(approved.waiting, undefined);
  assert.equal(approved.waitingAt, undefined);
  assert.equal(approved.inFlight, true);
  assert.equal(approved.confirmedAt, now + 6);
  assert.equal(approved.answeredAt, now + 6);
  assert.equal(approved.phase, 'publish');
  append(tool('function_call_output', now + 7, 'push'));
  append(tool('function_call', now + 8, 'question', { name: 'request_user_input' }));
  assert.equal(readLifecycle(file).progress.waiting, 'waiting');
  assert.equal(readLifecycle(file).progress.answeredAt, now + 6);
  append(tool('function_call_output', now + 9, 'question'));
  assert.equal(readLifecycle(file).progress.answeredAt, now + 9);
  append(event('task_complete', now + 10, { turn_id: 'approved' }));
  const finished = readLifecycle(file).progress;
  assert.equal(finished.waiting, undefined);
  assert.equal(finished.waitingAt, undefined);
  assert.equal(finished.inFlight, false);
  append(event('turn_started', now + 11, { turn_id: 'another' }));
  assert.equal(readLifecycle(file).progress.answeredAt, undefined);
});

test('a yielded terminal command stays in flight while its actual process is still running', () => {
  const now = Date.now();
  const file = transcript('command.jsonl', [event('turn_started', now, { turn_id: 'live' }),
    tool('function_call', now + 1, 'tests', { name: 'exec_command', arguments: '{"cmd":"npm test"}' }),
    event('item_completed', now + 2, { item: { type: 'CommandExecution', id: 'tests', status: 'inProgress' } }),
    tool('function_call_output', now + 2, 'tests', { output: 'Chunk ID: 303abc\nWall time: 10.01 seconds\nProcess running with session ID 123\nOriginal token count: 0' }),
  ]);
  assert.equal(readLifecycle(file).progress.inFlight, true);
  const append = entry => fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  append(tool('function_call', now + 3, 'check', { name: 'write_stdin', arguments: '{"session_id":123}' }));
  assert.equal(readLifecycle(file).progress.inFlight, true);
  append(tool('function_call_output', now + 4, 'check', { output: 'Process exited with code 0' }));
  assert.equal(readLifecycle(file).progress.inFlight, false);
  assert.equal(readLifecycle(file).progress.phase, 'test');
});

test('native tool events without call ids close cleanly, and explicit failures differ from interruptions', () => {
  const now = Date.now();
  const file = transcript('native.jsonl', [event('turn_started', now, { turn_id: 'native' }),
    event('exec_command_begin', now + 1, { command: ['powershell.exe', '-Command', 'npm test'] }),
  ]);
  const append = entry => fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  assert.equal(readLifecycle(file).progress.phase, 'test');
  append(event('exec_command_end', now + 2));
  assert.equal(readLifecycle(file).progress.inFlight, false);
  append(tool('tool', now + 3, undefined, { name: 'apply_patch' }));
  assert.equal(readLifecycle(file).progress.phase, 'edit');
  append(tool('tool_output', now + 4));
  assert.equal(readLifecycle(file).progress.inFlight, false);
  append(event('turn_failed', now + 5, { turn_id: 'native' }));
  const failed = readLifecycle(file);
  assert.equal(failed.event, 'error');
  assert.equal(failed.interrupted, false);
});

test('large active rollouts read only newly appended tool activity and keep the lifecycle timestamp intact', context => {
  const now = Date.now();
  const file = transcript('large-progress.jsonl', [
    event('task_started', now - 30), event('turn_complete', now - 25),
    event('task_started', now, { turn_id: 'latest' }),
    event('plan_update', now + 1, { plan: [{ status: 'completed' }, { status: 'pending' }] }),
    tool('function_call', now + 2, 'read', { name: 'exec_command', arguments: '{"cmd":"rg private"}' }),
    tool('function_call_output', now + 3, 'read', { output: 'x'.repeat(2100000) }),
  ]);
  const first = readLifecycle(file);
  assert.equal(first.progress.phase, 'investigate');
  assert.equal(first.progress.inFlight, false);
  assert.equal(first.progress.confirmedAt, now + 3);
  assert.equal(first.progress.total, 2);
  const read = context.mock.method(fs, 'readSync');
  fs.appendFileSync(file, JSON.stringify(tool('custom_tool_call', now + 4, 'patch', { name: 'apply_patch' })) + '\n');
  const latest = readLifecycle(file);
  assert.equal(latest.at, now);
  assert.equal(latest.progress.phase, 'edit');
  assert.equal(latest.progress.inFlight, true);
  assert.equal(latest.progress.completed, 1);
  assert.ok(read.mock.calls.reduce((sum, call) => sum + call.result, 0) < 2048);
});

test('a resumed Desktop prompt preview is recovered on a follow-up without overriding manual edits', async context => {
  const { handleHookEvent, runAsyncWorker, getSyncHealth, regenerateSingleSession, applyRegeneratedTitle } = await import('../src/engine.mjs');
  const { getSessionRecord, saveConfig, upsertSessionRecord } = await import('../src/config.mjs');
  const settings = new DatabaseSync(path.join(codex.CODEX_DIR, '.codex-global-state.sqlite'));
  settings.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  context.after(() => { settings.exec('DROP TABLE settings'); settings.close(); });
  database.exec('DROP TABLE IF EXISTS threads; CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, first_user_message TEXT, created_at_ms INTEGER, rollout_path TEXT)');
  saveConfig({ protectionMode: 'strict', titleStyle: 'topic', llm: { enabled: true, baseUrl: 'https://mock.invalid', retitleOnTurns: [1] } });
  const id = '01a27452-54ab-7e33-a72a-111111111111';
  const created = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16);
  const link = 'https://example.com/agent-title-sync.git';
  const root = '我已经将 [' + link + '](' + link + ') 部署在另一台电脑上，请帮我检查为什么新会话没有生成标题。';
  const preview = root.replace('[' + link + '](' + link + ')', link).slice(0, 59).trimEnd() + '…';
  const current = '⏳ ' + preview;
  const file = transcript('resumed.jsonl', [{ type: 'session_meta', payload: { id, originator: 'Codex Desktop' } }, message('user', '继续')]);
  database.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run(id, current, root, created + 6 * 3600000, file);
  const writeIndex = (name, at) => fs.appendFileSync(codex.CODEX_INDEX_PATH, JSON.stringify({ id, thread_name: name, updated_at: new Date(at) }) + String.fromCharCode(10));
  writeIndex(preview, created + 54000);
  writeIndex('🔍 排查中 0/3 ' + preview, created + 60000);
  writeIndex(preview + ' [测试中] 2/3', created + 75000);
  writeIndex(current, created + 7 * 3600000);
  const record = { lastHookAt: Date.now(), lastWrittenTitle: current, lastWrittenCore: preview, coreTitle: preview, locked: true, turnCount: 3 };
  upsertSessionRecord('codex', id, record);
  const hint = { event: 'start', transcriptPath: file };
  assert.equal(codex.readTitle(id, hint).desktopPreview, true);
  assert.deepEqual((await codex.readContext(id, hint)).userMessages, [root, '继续']);
  upsertSessionRecord('codex', id, { manualAt: Date.now() });
  assert.equal(codex.readTitle(id, hint).desktopPreview, undefined);
  upsertSessionRecord('codex', id, { manualAt: undefined });
  const model = context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(options.body.includes('另一台电脑'));
    const content = JSON.stringify({ titles: { standard: '排查自动标题同步' }, state: 'done', keepTitle: false });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const candidate = await regenerateSingleSession('codex', id, { apply: false });
  assert.ok(candidate.ok);
  const manualKey = 'manually-named-thread:' + JSON.stringify(['local', null, id]);
  settings.prepare('INSERT INTO settings VALUES (?,?)').run(manualKey, 'true');
  assert.equal((await applyRegeneratedTitle(candidate)).skipped, true);
  assert.equal(codex.readTitle(id).rawTitle, current);
  settings.prepare('DELETE FROM settings WHERE key=?').run(manualKey);
  const jobs = [];
  const invoke = turn => handleHookEvent('codex', 'UserPromptSubmit', { session_id: id, turn_id: turn, prompt: '继续', transcript_path: file }, job => jobs.push(job));
  await invoke('resumed');
  assert.equal(jobs[0].canRename, true);
  await runAsyncWorker(jobs[0]);
  assert.equal(codex.readTitle(id).rawTitle, '⏳ 排查自动标题同步');
  assert.equal(getSessionRecord('codex', id).locked, false);
  assert.equal((await getSyncHealth({ includePending: false })).codex.lastHookHasSummary, true);
  await invoke('next');
  assert.equal(jobs.length, 1);
  assert.equal(model.mock.callCount(), 2);

  // On first contact the preview itself may take the entire title budget.
  const freshId = '01a27452-54ab-7e33-a72a-222222222222';
  const freshFile = transcript('first-contact.jsonl', [{ type: 'session_meta', payload: { id: freshId, originator: 'Codex Desktop' } }, message('user', '继续')]);
  database.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run(freshId, preview, root, created, freshFile);
  fs.appendFileSync(codex.CODEX_INDEX_PATH, JSON.stringify({ id: freshId, thread_name: preview, updated_at: new Date(created + 54000) }) + String.fromCharCode(10));
  await handleHookEvent('codex', 'UserPromptSubmit', { session_id: freshId, turn_id: 'new', prompt: '继续', transcript_path: freshFile }, job => jobs.push(job));
  assert.equal(jobs[1].canRename, true);
  await runAsyncWorker({ ...jobs[1], checkFirstTitle: false });
  assert.equal(codex.readTitle(freshId).rawTitle, '⏳ 排查自动标题同步');
  assert.equal(model.mock.callCount(), 3);
});

test('Desktop uses the first hook for a link label before the prompt lands, without copying its status', async context => {
  const { handleHookEvent, runAsyncWorker } = await import('../src/engine.mjs');
  const { getSessionRecord, saveConfig } = await import('../src/config.mjs');
  const settings = new DatabaseSync(path.join(codex.CODEX_DIR, '.codex-global-state.sqlite'));
  settings.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  context.after(() => { settings.exec('DROP TABLE settings'); settings.close(); });
  database.exec('DROP TABLE IF EXISTS threads; CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, first_user_message TEXT, created_at_ms INTEGER, rollout_path TEXT)');
  saveConfig({ protectionMode: 'strict', titleStyle: 'topic', llm: { enabled: true, baseUrl: 'https://mock.invalid' } });
  const id = '33332222-1111-4444-8888-111122221234';
  const title = '✅ 上一轮开发';
  const prompt = `[${title}](codex://threads/01a27452-54ab-7e33-a72a-222222222222)`;
  const file = transcript('link.jsonl', [{ type: 'session_meta', payload: { id, originator: 'Codex Desktop' } }]);
  database.prepare('INSERT INTO threads VALUES (?, ?, NULL, ?, ?)').run(id, title, Date.now() - 3000, file);
  fs.appendFileSync(codex.CODEX_INDEX_PATH, JSON.stringify({ id, thread_name: title, updated_at: new Date() }) + '\n');
  const jobs = [];
  await handleHookEvent('codex', 'UserPromptSubmit', { session_id: id, turn_id: 'first', prompt, transcript_path: file }, job => jobs.push(job));
  assert.equal(getSessionRecord('codex', id).locked, false);
  assert.equal(codex.readTitle(id).rawTitle, '⏳ 上一轮开发');
  database.prepare('UPDATE threads SET first_user_message=? WHERE id=?').run(prompt, id);
  const model = context.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    titles: { standard: '核实后续开发需求' }, state: 'done', keepTitle: false,
  }) } }] }));
  await runAsyncWorker({ ...jobs[0], checkFirstTitle: false });
  assert.equal(model.mock.callCount(), 1);
  assert.equal(codex.readTitle(id).rawTitle, '⏳ 核实后续开发需求');
  assert.equal(getSessionRecord('codex', id).llmTitledTurn, 1);

  const delayed = '33332222-1111-4444-8888-111122223456';
  const pathDelayed = transcript('delayed.jsonl', [{ type: 'session_meta', payload: { id: delayed, originator: 'Codex Desktop' } }]);
  database.prepare('INSERT INTO threads VALUES (?, ?, NULL, ?, ?)').run(delayed, title, Date.now() - 2000, pathDelayed);
  await handleHookEvent('codex', 'UserPromptSubmit', { session_id: delayed, turn_id: 'first', prompt, transcript_path: pathDelayed }, job => jobs.push(job));
  assert.equal(codex.readTitle(delayed).rawTitle, title);
  fs.appendFileSync(codex.CODEX_INDEX_PATH, JSON.stringify({ id: delayed, thread_name: title, updated_at: new Date() }) + '\n');
  await runAsyncWorker(jobs[1]);
  assert.equal(model.mock.callCount(), 2);
  assert.equal(codex.readTitle(delayed).rawTitle, '⏳ 核实后续开发需求');
  assert.equal(getSessionRecord('codex', delayed).locked, false);
});

test('Desktop restores an escaped URL with nonbreaking spaces after a stop and protects edits during generation', async context => {
  const { handleHookEvent, runAsyncWorker, listAllSessions } = await import('../src/engine.mjs');
  const { getSessionRecord, upsertSessionRecord } = await import('../src/config.mjs');
  const question = '我开通了此网站的一个月 Max 会员，介绍一下它可以用来做什么，帮我最大化利用其价值。';
  const prompt = 'https\\://editor.example.org/\u00a0 ' + question;
  const core = ('https://editor.example.org/ ' + question).slice(0, 59).trimEnd() + '…';
  const final = '✅ ' + core;
  const { id, file, index, settings, manualKey } = await indexedDesktopSession(context, {
    prompt, titles: [core, '⏳ ' + core, '⏹️ ' + core, '⏳ ' + core, final],
  });
  upsertSessionRecord('codex', id, { eventId: 'stop', lastHookEvent: 'stop', lastHookAt: Date.now(), lastWriteAt: Date.now(),
    lastWrittenTitle: final, lastWrittenCore: core, coreTitle: core, locked: true, lockSource: 'unknown', turnCount: 1 });
  const [row] = await listAllSessions({ agent: 'codex', query: id });
  assert.equal(row.desktopPreview, true);
  assert.equal(row.locked, false);
  assert.deepEqual((await codex.readContext(id, { event: 'stop', transcriptPath: file })).userMessages, [prompt]);
  const manual = '我自己取的标题';
  const calls = context.mock.method(globalThis, 'fetch', async () => {
    settings.prepare('INSERT INTO settings VALUES (?,?)').run(manualKey, 'true');
    database.prepare('UPDATE threads SET name=? WHERE id=?').run(manual, id);
    index(manual);
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      keyword: '会员权益', summaries: { standard: '规划使用方案' }, state: 'done', keepTitle: false,
    }) } }] });
  });
  const jobs = [];
  await handleHookEvent('codex', 'UserPromptSubmit', {
    session_id: id, turn_id: 'resume', prompt: '继续', transcript_path: file,
  }, job => jobs.push(job));
  assert.equal(jobs[0].canRename, true);
  await runAsyncWorker(jobs[0]);
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(codex.readTitle(id, { verifyDesktop: true }).rawTitle, manual);
  assert.equal(getSessionRecord('codex', id).llmTitledTurn, 0);
  assert.equal((await listAllSessions({ agent: 'codex', query: id }))[0].titleOrigin, 'manual');
});

test('Desktop validates threads.preview when the first message and hook prompt are missing', async context => {
  const { handleHookEvent, runAsyncWorker } = await import('../src/engine.mjs');
  const question = '建立示例项目并说明首次安装流程，再检查导入数据和导出文件的步骤。';
  const prompt = '[https\\://example.org/](https://example.org/) ' + question;
  const { id, file } = await indexedDesktopSession(context, {
    prompt, firstUserMessage: null, titles: ['https://example.org/ ' + question],
  });
  const calls = context.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content:
    JSON.stringify({ keyword: '示例项目', summaries: { standard: '说明安装流程' }, state: 'done', keepTitle: false }),
  } }] }));
  const jobs = [];
  await handleHookEvent('codex', 'UserPromptSubmit', { session_id: id, turn_id: 'first', transcript_path: file }, job => jobs.push(job));
  assert.equal(jobs[0].canRename, true);
  await runAsyncWorker({ ...jobs[0], checkFirstTitle: false });
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(codex.readTitle(id).rawTitle, '⏳ 示例项目 • 说明安装流程');
});

test('Desktop validates escaped link punctuation without altering the model input or ordinary paths', async context => {
  const prompt = '[文档]\\(https\\://example.org/demo\\)\u00a0 查看 C:\\work\\demo 的安装步骤';
  const expected = '[文档](https://example.org/demo) 查看 C:\\work\\demo 的安装步骤';
  const { id } = await indexedDesktopSession(context, { prompt, titles: [expected] });
  const live = await codex.readContext(id, { verifyDesktop: true });
  assert.equal(live.desktopPreview, true);
  assert.deepEqual(live.userMessages, [prompt]);
  database.prepare('UPDATE threads SET first_user_message=? WHERE id=?').run(prompt.replace('work', 'other'), id);
  assert.equal(codex.readTitle(id, { verifyDesktop: true }).titleSource, 'unknown');
});

test('Desktop protects edits and incomplete prompts even when the stored preview looks similar', async context => {
  const { upsertSessionRecord } = await import('../src/config.mjs');
  const { listAllSessions, getSessionHistory } = await import('../src/engine.mjs');
  const prompt = '整理我的项目采购记录并生成月度报表。'.repeat(5);
  const core = prompt.slice(0, 59) + '…';
  const { id, index } = await indexedDesktopSession(context, { prompt, firstUserMessage: null, preview: core, titles: [core] });
  assert.equal(codex.readTitle(id, { verifyDesktop: true }).titleSource, 'unknown');
  database.prepare('UPDATE threads SET preview=? WHERE id=?').run(prompt, id);
  assert.equal(codex.readTitle(id, { verifyDesktop: true }).desktopPreview, true);
  index('这是我手动命名的项目');
  index(core);
  upsertSessionRecord('codex', id, { locked: true, lockSource: 'unknown', coreTitle: core,
    lastWrittenCore: core, lastWrittenTitle: core, lastHookAt: Date.now(), turnCount: 1 });
  assert.equal((await listAllSessions({ agent: 'codex', query: id }))[0].locked, true);
  assert.equal((await getSessionHistory('codex', id)).locked, true);
});

test('a delayed Desktop prompt echo restores the generated title without a second model call', async context => {
  const { handleHookEvent, runAsyncWorker } = await import('../src/engine.mjs');
  const { getSessionRecord } = await import('../src/config.mjs');
  const local = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = home;
  context.after(() => {
    if (local === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = local;
  });
  const prompt = 'https\\://example.org/ 介绍会员功能并规划本月的学习路径';
  const echo = 'https://example.org/ 介绍会员功能并规划本月的学习路径';
  const { id, file, index } = await indexedDesktopSession(context, { prompt, titles: [echo] });
  const calls = context.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content:
    JSON.stringify({ keyword: '会员功能', summaries: { standard: '规划学习路径' } }),
  } }] }));
  const jobs = [];
  const payload = { session_id: id, turn_id: 'first', transcript_path: file, prompt };
  await handleHookEvent('codex', 'UserPromptSubmit', payload, job => jobs.push(job));
  await runAsyncWorker({ ...jobs[0], checkFirstTitle: false });
  assert.equal(codex.readTitle(id).rawTitle, '⏳ 会员功能 • 规划学习路径');
  database.prepare('UPDATE threads SET name=? WHERE id=?').run(echo, id);
  const at = Date.now();
  index(echo, at);
  const check = () => codex.readTitle(id, { verifyDesktop: true }).desktopPreview;
  assert.equal(check(), undefined);
  const folder = path.join(home, 'Codex', 'Logs', ...new Date(at).toISOString().slice(0, 10).split('-'));
  fs.mkdirSync(folder, { recursive: true });
  const fileName = path.join(folder, 'codex-desktop-' + randomUUID() + '-100-t0-test.log');
  const log = new Date(at + 2).toISOString() + ' info [AppServerConnection] response_routed conversationId=' + id +
    ' durationMs=7 errorCode=null method=thread/name/set originWebcontentsId=null queueWaitMs=0\n';
  fs.writeFileSync(fileName, log.replace('originWebcontentsId=null', 'originWebcontentsId=20'));
  assert.equal(check(), undefined);
  fs.writeFileSync(fileName, log);
  assert.equal(check(), true);
  await handleHookEvent('codex', 'Stop', { ...payload, last_assistant_message: '完成' }, job => jobs.push(job));
  assert.equal(codex.readTitle(id).rawTitle, '✅ 会员功能 • 规划学习路径');
  assert.equal(getSessionRecord('codex', id).locked, false);
  assert.equal(calls.mock.callCount(), 1);
});

test('a deferred summary cannot replace the outcome of a finished Codex turn', async context => {
  const { handleHookEvent, runAsyncWorker } = await import('../src/engine.mjs');
  const { getSessionRecord, updateConfig } = await import('../src/config.mjs');
  const prompt = '检查本地发布版本';
  const { id, file } = await indexedDesktopSession(context, { prompt, titles: [] });
  updateConfig({ agents: { codex: { desktopSync: false } } });
  const payload = { session_id: id, turn_id: 'summary', transcript_path: file };
  const append = (type, fields) => fs.appendFileSync(file, JSON.stringify(event(type, Date.now(), { turn_id: payload.turn_id, ...fields })) + '\n');
  const calls = context.mock.method(globalThis, 'fetch', async () => {
    if (payload.turn_id === 'late-failure') append('turn_failed');
    const content = JSON.stringify({ keyword: '版本', summaries: { standard: '检查本地发布' }, state: 'error' });
    return Response.json({ choices: [{ message: { content } }] });
  });
  append('task_started');
  await handleHookEvent('codex', 'UserPromptSubmit', { ...payload, prompt }, () => {});
  const jobs = [];
  const message = '正式版已上线。';
  await handleHookEvent('codex', 'Stop', { ...payload, last_assistant_message: message }, job => jobs.push(job));
  assert.equal(getSessionRecord('codex', id).statusDetail, 'done');
  append('task_complete', { last_agent_message: message });
  assert.equal(jobs.length, 1);
  await runAsyncWorker({ ...jobs[0], checkFirstTitle: false });
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(codex.readTitle(id).rawTitle, '✅ 版本 • 检查本地发布');
  assert.equal(getSessionRecord('codex', id).statusDetail, 'done');
  updateConfig({ llm: { retitleOnTurns: [2] } });
  payload.turn_id = 'late-failure';
  append('task_started');
  await handleHookEvent('codex', 'UserPromptSubmit', { ...payload, prompt }, () => {});
  await handleHookEvent('codex', 'Stop', { ...payload, last_assistant_message: message }, job => jobs.push(job));
  assert.equal(jobs.length, 2);
  await runAsyncWorker(jobs[1]);
  assert.equal(calls.mock.callCount(), 2);
  assert.equal(getSessionRecord('codex', id).statusDetail, 'error');
  assert.equal(codex.readTitle(id).rawTitle, '❌ 版本 • 检查本地发布');
});

test('background recovery verifies a late index, claims an abandoned job once and retains the terminal status', async context => {
  const { handleHookEvent, retryPendingTitle } = await import('../src/engine.mjs');
  const { getSessionRecord, updateConfig } = await import('../src/config.mjs');
  const prompt = 'https\\://example.org/ ' + '梳理会员选购方案和使用步骤。'.repeat(5);
  const echo = prompt.replace('https\\:', 'https:').slice(0, 59) + '…';
  const { id, file, index } = await indexedDesktopSession(context, { prompt, titles: [] });
  const initial = Date.now() - 3 * 60 * 1000;
  database.prepare('UPDATE threads SET name=?, created_at_ms=? WHERE id=?').run(echo, initial - 5000, id);
  const calls = context.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content:
    JSON.stringify({ keyword: '会员', summaries: { standard: '梳理使用步骤' }, state: 'error' }),
  } }] }));
  const payload = { session_id: id, turn_id: 'first', transcript_path: file };
  const record = () => getSessionRecord('codex', id);
  const recover = () => retryPendingTitle({ background: true });
  await handleHookEvent('codex', 'UserPromptSubmit', { ...payload, prompt }, () => false);
  fs.appendFileSync(file, JSON.stringify(event('task_complete', Date.now(), { turn_id: 'first', last_agent_message: '完成' })) + '\n');
  await handleHookEvent('codex', 'Stop', { ...payload, last_assistant_message: '完成' }, () => false);
  assert.equal(record().locked, true);
  assert.equal(record().lastWrittenTitle, undefined);
  let now = Date.now() + 120000;
  context.mock.method(Date, 'now', () => now);
  await recover();
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(record().pendingTitleRetry.attempts, 0);
  index(echo, initial);
  now += 61000;
  updateConfig({ agents: { codex: { reconcile: false } } });
  await recover();
  assert.equal(calls.mock.callCount(), 0);
  updateConfig({ agents: { codex: { reconcile: true } } });
  await Promise.all([recover(), recover()]);
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(codex.readTitle(id).rawTitle, '✅ 会员 • 梳理使用步骤');
  assert.equal(record().locked, false);
  assert.equal(record().pendingTitleRetry, undefined);
  assert.equal(record().manualAt, undefined);
});

for (const scenario of ['verified', 'manual', 'unknown']) {
  test('background recovery checks old Codex locks without a retry record: ' + scenario, async context => {
    const { getSessionRecord, upsertSessionRecord } = await import('../src/config.mjs');
    const { retryPendingTitle, listAllSessions } = await import('../src/engine.mjs');
    const prompt = 'https\\://example.org/ 建议适合新手的项目';
    const core = scenario === 'unknown' ? '保留现有工作记录' : 'https://example.org/ 建议适合新手的项目';
    const original = '✅ ' + core;
    const { id, file, settings, manualKey } = await indexedDesktopSession(context, { prompt, titles: [core, original] });
    const at = Date.now();
    fs.appendFileSync(file, JSON.stringify(event('task_complete', at, { turn_id: 'latest', last_agent_message: '完成' })) + '\n');
    upsertSessionRecord('codex', id, { eventId: 'legacy', lastHookEvent: 'stop', lastHookAt: at, turnId: 'latest',
      status: 'done', transcriptPath: file, lastWrittenTitle: original, lastWrittenCore: core, coreTitle: core,
      locked: true, lockSource: 'unknown', turnCount: 2 });
    let now = at + 120000;
    context.mock.method(Date, 'now', () => now);
    const model = context.mock.method(globalThis, 'fetch', async () => {
      if (scenario === 'manual') settings.prepare('INSERT INTO settings VALUES (?,?)').run(manualKey, 'true');
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        keyword: '新手项目', summaries: { standard: '整理入门建议' }, state: 'done',
      }) } }] });
    });
    for (let check = 0; check < 7; check++) {
      await retryPendingTitle({ background: true });
      now += 3600001;
    }
    assert.equal(model.mock.callCount(), scenario === 'unknown' ? 0 : 1);
    assert.equal(getSessionRecord('codex', id).pendingTitleRetry, undefined);
    const [row] = await listAllSessions({ agent: 'codex', query: id });
    assert.equal(row.title, scenario === 'verified' ? '✅ 新手项目 • 整理入门建议' : original);
    assert.equal(row.locked, scenario !== 'verified');
    assert.equal(row.titleRecovery, undefined);
  });
}

test('a completed continuation recovers after interruption with no first title write or second start hook', async context => {
  const { handleHookEvent, retryPendingTitle } = await import('../src/engine.mjs');
  const { getSessionRecord } = await import('../src/config.mjs');
  const prompt = 'https\\://example.org/ ' + '介绍网站会员功能和导出步骤。'.repeat(5);
  const preview = prompt.replace('https\\:', 'https:').slice(0, 59) + '…';
  const { id, file } = await indexedDesktopSession(context, { prompt, titles: [preview] });
  const calls = context.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content:
    JSON.stringify({ keyword: '会员', summaries: { standard: '介绍导出步骤' }, state: 'error' }),
  } }] }));
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  const append = (type, turn, data = {}) => fs.appendFileSync(file,
    JSON.stringify(event(type, now, { turn_id: turn, ...data })) + '\n');
  const payload = { session_id: id, turn_id: 'first', transcript_path: file };
  append('task_started', 'first');
  await handleHookEvent('codex', 'UserPromptSubmit', { ...payload, prompt }, () => false);
  append('turn_aborted', 'first');
  await handleHookEvent('codex', 'Interrupt', payload, () => false);
  now += 120000;
  await retryPendingTitle({ background: true });
  assert.equal(calls.mock.callCount(), 0);
  append('task_started', 'continued');
  now += 5000;
  append('task_complete', 'continued', { last_agent_message: '请验收' });
  now += 10000;
  await retryPendingTitle({ background: true });
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(codex.readTitle(id).rawTitle, '📋 会员 • 介绍导出步骤');
  assert.equal(getSessionRecord('codex', id).turnId, 'continued');
});

test('a 60-character preview gets a temporary title and active or manually named threads block retries', async context => {
  const { handleHookEvent, runAsyncWorker, retryPendingTitle } = await import('../src/engine.mjs');
  const { getSessionRecord, updateConfig } = await import('../src/config.mjs');
  const prompt = 'https\\://example.org/ ' + '分析近期账单中的费用项目并整理报表。'.repeat(5);
  const preview = prompt.replace('https\\:', 'https:').slice(0, 59) + '…';
  const { id, file, settings, manualKey } = await indexedDesktopSession(context, { prompt, titles: [preview] });
  updateConfig({ llm: { model: 'first', fallbackModel: 'second' }, agents: { codex: { desktopSync: true } } });
  const calls = context.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }));
  const payload = { session_id: id, turn_id: 'first', transcript_path: file };
  const jobs = [];
  const result = await handleHookEvent('codex', 'UserPromptSubmit', { ...payload, prompt }, job => jobs.push(job));
  assert.ok(result.hookSpecificOutput?.additionalContext.includes(jobs[0].eventId));
  await runAsyncWorker({ ...jobs[0], checkFirstTitle: false });
  await handleHookEvent('codex', 'Stop', { ...payload, last_assistant_message: '完成' }, job => jobs.push(job));
  const record = () => getSessionRecord('codex', id);
  assert.equal(calls.mock.callCount(), 2);
  assert.ok(record().pendingTitleRetry);
  const temporary = '✅ 待摘要 • 分析近期账单中的费用项目并整理报表';
  assert.equal(codex.readTitle(id).rawTitle, temporary);
  let now = Date.now() + 125000;
  context.mock.method(Date, 'now', () => now);
  fs.appendFileSync(file, JSON.stringify(event('task_started', now, { turn_id: 'next' })) + '\n');
  await retryPendingTitle({ background: true });
  assert.equal(record().pendingTitleRetry.attempts, 0);
  now += 61000;
  fs.appendFileSync(file, JSON.stringify(event('task_complete', now, { turn_id: 'next' })) + '\n');
  await retryPendingTitle({ background: true });
  assert.equal(record().pendingTitleRetry.attempts, 0);
  now += 310000;
  fs.appendFileSync(file, JSON.stringify(event('task_complete', now, { turn_id: 'first' })) + '\n');
  settings.prepare('INSERT INTO settings VALUES (?,?)').run(manualKey, 'true');
  const guarded = await codex.writeTitle(id, '过期的模型标题', { expectedTitle: temporary, guardManual: true, lifecycle: true });
  assert.equal(guarded.titleChanged, true);
  settings.exec('ALTER TABLE settings RENAME TO temporarily_unavailable');
  try {
    const uncertain = await codex.writeTitle(id, '缺失标记', { expectedTitle: temporary, guardManual: true });
    assert.equal(uncertain.ok, false);
  } finally {
    settings.exec('ALTER TABLE temporarily_unavailable RENAME TO settings');
  }
  await retryPendingTitle({ background: true });
  assert.equal(record().pendingTitleRetry, undefined);
  assert.equal(calls.mock.callCount(), 2);
  assert.equal(codex.readTitle(id).rawTitle, temporary);
});

test('a second Desktop truncation is recoverable only while every indexed change is explained', async context => {
  const { getSessionHistory, listAllSessions } = await import('../src/engine.mjs');
  const { upsertSessionRecord } = await import('../src/config.mjs');
  const settings = new DatabaseSync(path.join(codex.CODEX_DIR, '.codex-global-state.sqlite'));
  settings.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  context.after(() => { settings.exec('DROP TABLE settings'); settings.close(); });
  database.exec('DROP TABLE IF EXISTS threads; CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, first_user_message TEXT, created_at_ms INTEGER, rollout_path TEXT)');
  const id = '01a27452-54ab-7e33-a72a-333333334444';
  const created = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16);
  const prompt = '检查长标题的首次截断和随后桌面状态写入。'.repeat(5);
  const preview = prompt.slice(0, 59) + '…';
  const running = '⏳ ' + preview;
  const echo = running.slice(0, 59) + '…';
  const current = '✅ ' + echo.slice(2);
  const file = transcript('second-cut.jsonl', [{ type: 'session_meta', payload: { id, originator: 'Codex Desktop' } }]);
  database.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run(id, current, prompt, created, file);
  const index = (name, offset) => fs.appendFileSync(codex.CODEX_INDEX_PATH,
    JSON.stringify({ id, thread_name: name, updated_at: new Date(created + offset) }) + '\n');
  index(preview, 900);
  index(running, 2500);
  index(echo, 28000);
  index(current, 1300000);
  upsertSessionRecord('codex', id, { locked: true, lastHookAt: Date.now(), turnCount: 1,
    lastWrittenTitle: current, lastWrittenCore: echo.slice(2), coreTitle: echo.slice(2) });
  assert.equal((await getSessionHistory('codex', id)).locked, false);
  const [row] = await listAllSessions({ agent: 'codex', query: id });
  assert.equal(row.desktopPreview, true);
  assert.equal(row.locked, false);
  index('自行修改过的标题', 1300100);
  index(current, 1300200);
  assert.equal((await getSessionHistory('codex', id)).locked, true);
  assert.equal((await codex.writeTitle(id, '不应写入', { expectedTitle: current, expectedPreviewAt: row.previewAt })).titleChanged, true);
});

test('Codex Desktop native names are recognized before and after a first-turn summary, with manual edits protected', async context => {
  const { handleHookEvent, runAsyncWorker } = await import('../src/engine.mjs');
  const { getSessionRecord, saveConfig } = await import('../src/config.mjs');
  const local = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = home;
  context.after(() => {
    if (local === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = local;
  });
  const settings = new DatabaseSync(path.join(codex.CODEX_DIR, '.codex-global-state.sqlite'));
  context.after(() => settings.close());
  settings.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  database.exec(`DROP TABLE IF EXISTS threads;
    CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, first_user_message TEXT, created_at_ms INTEGER, rollout_path TEXT)`);
  saveConfig({ titleStyle: 'keywords', protectionMode: 'strict', llm: { enabled: true, baseUrl: 'https://mock.invalid', apiKey: '' } });
  const sessionId = '33332222-1111-4444-8888-111122223333';
  const file = transcript('desktop.jsonl', [{ type: 'session_meta', payload: { id: sessionId, originator: 'Codex Desktop' } }]);
  const payload = { session_id: sessionId, turn_id: 'first', prompt: '排查连接池故障', transcript_path: file };
  const createdAt = Date.parse('2026-12-14T02:00:01.176Z');
  database.prepare('INSERT INTO threads VALUES (?,NULL,?,?,?)').run(sessionId, payload.prompt, createdAt, file);
  const folder = path.join(home, 'Codex', 'Logs', '2026', '12', '14');
  fs.mkdirSync(folder, { recursive: true });
  const instance = 'codex-desktop-11112222-3333-4444-8888-555566667777';
  const generation = path.join(folder, instance + '-100-t0-i1-000022-0.log');
  const response = path.join(folder, instance + '-200-t0-i1-000121-0.log');
  const native = 'Check the connection pool';
  const writeDesktopName = (name, updatedAt) => {
    database.prepare('UPDATE threads SET name=? WHERE id=?').run(name, sessionId);
    fs.appendFileSync(codex.CODEX_INDEX_PATH, JSON.stringify({ id: sessionId, thread_name: name, updated_at: updatedAt }) + '\n');
  };
  const update = '2026-12-14T02:00:15.256373Z';
  const trailingNoise = '2026-12-14T02:01:01.000Z info [worker] unrelated event\n'.repeat(12000);
  const jobs = [];
  await handleHookEvent('codex', 'UserPromptSubmit', payload, job => jobs.push(job));
  const model = context.mock.method(globalThis, 'fetch', async () => {
    writeDesktopName(native, update);
    fs.writeFileSync(generation, '2026-12-14T02:00:15.245Z info [ephemeral-generation] ephemeral_generation_token_usage feature=thread_title status=success totalTokens=30\n' + trailingNoise);
    fs.writeFileSync(response, `2026-12-14T02:00:15.259Z info [AppServerConnection] response_routed conversationId=${sessionId} durationMs=11 errorCode=null method=thread/name/set originWebcontentsId=null queueWaitMs=0\n` + trailingNoise);
    const content = JSON.stringify({ keyword: '数据库', summaries: { standard: '排查连接池故障' }, state: 'done', keepTitle: false });
    return Response.json({ choices: [{ message: { content } }] });
  });
  await runAsyncWorker({ ...jobs[0], checkFirstTitle: false });
  assert.equal(model.mock.callCount(), 1);
  assert.equal(codex.readTitle(sessionId).rawTitle, '⏳ 数据库 • 排查连接池故障');
  assert.equal(getSessionRecord('codex', sessionId).locked, false);
  writeDesktopName(native, update);
  assert.equal(codex.readTitle(sessionId).titleSource, 'unknown');
  assert.equal((await codex.readContext(sessionId, { event: 'stop' })).nativeTitle, true);
  await handleHookEvent('codex', 'Stop', { ...payload, last_assistant_message: '已完成' }, job => jobs.push(job));
  assert.equal(codex.readTitle(sessionId).rawTitle, '✅ 数据库 • 排查连接池故障');
  assert.equal(getSessionRecord('codex', sessionId).llmTitledTurn, 1);
  writeDesktopName(native, update);
  const hint = { event: 'start', transcriptPath: file };
  const verified = codex.readTitle(sessionId, hint);
  assert.equal(verified.nativeTitle, true);
  const originalLog = fs.readFileSync(response, 'utf8');
  for (const log of ['', originalLog.replace(sessionId, 'other-thread'), originalLog.replace('errorCode=null', 'errorCode=1'),
    originalLog + originalLog.replace(sessionId, 'other-thread')]) {
    fs.writeFileSync(response, log);
    assert.equal(codex.readTitle(sessionId, hint).titleSource, 'unknown');
  }
  fs.writeFileSync(response, originalLog);
  writeDesktopName(native, '2026-12-14T02:00:15.500Z');
  assert.equal(codex.readTitle(sessionId, hint).titleSource, 'unknown');
  writeDesktopName(native, update);
  settings.prepare('INSERT INTO settings VALUES (?,?)').run(`manually-named-thread:${JSON.stringify(['local', null, sessionId])}`, 'true');
  assert.equal(codex.readTitle(sessionId, hint).titleSource, 'manual');
  const blocked = await codex.writeTitle(sessionId, '过时的候选', { expectedTitle: native, expectedNativeAt: verified.indexedAt });
  assert.equal(blocked.titleChanged, true);
  await handleHookEvent('codex', 'UserPromptSubmit', { ...payload, turn_id: 'second' }, job => jobs.push(job));
  assert.equal(getSessionRecord('codex', sessionId).locked, true);
  assert.equal(codex.readTitle(sessionId).rawTitle, `⏳ ${native}`);
});

test('an in-flight upgrade recognizes an indexed running echo only after a confirmed stage write in this turn', async context => {
  const { handleHookEvent } = await import('../src/engine.mjs');
  const { getSessionRecord, upsertSessionRecord, saveConfig, loadConfig } = await import('../src/config.mjs');
  const previousConfig = loadConfig();
  const settings = new DatabaseSync(path.join(codex.CODEX_DIR, '.codex-global-state.sqlite'));
  context.after(() => { settings.close(); saveConfig(previousConfig); });
  settings.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)');
  saveConfig({ llm: { enabled: false }, agents: { codex: { desktopSync: true } } });
  database.exec('DROP TABLE IF EXISTS threads; CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, rollout_path TEXT)');
  const id = '33332222-1111-4444-8888-111122229999';
  const core = '更新  数据';
  const basic = `⏳ ${core}`;
  const stage = `🔧 修改中 ${core}`;
  const file = transcript('upgrade.jsonl', [{ type: 'session_meta', payload: { id, originator: 'Codex Desktop' } }]);
  const start = Date.now() - 90000;
  database.prepare('INSERT INTO threads VALUES (?,?,?)').run(id, basic, file);
  for (const [offset, thread_name] of [[100, basic], [20000, stage], [23000, basic]]) {
    fs.appendFileSync(codex.CODEX_INDEX_PATH, JSON.stringify({ id, thread_name, updated_at: new Date(start + offset) }) + '\n');
  }
  const hint = { immediate: true, event: 'stop' };
  upsertSessionRecord('codex', id, { lastWrittenCore: core, coreTitle: core, lastWrittenTitle: stage, locked: false,
    lastHookAt: start + 3000, lastWriteAt: start + 20010, desktopTurn: 'upgrade', desktopTitles: { running: stage } });
  assert.equal(codex.readTitle(id, hint).previousRunningTitle, undefined);
  upsertSessionRecord('codex', id, { lastHookAt: start });
  const key = `manually-named-thread:${JSON.stringify(['local', null, id])}`;
  settings.prepare('INSERT INTO settings VALUES (?,?)').run(key, 'true');
  assert.equal(codex.readTitle(id, hint).previousRunningTitle, undefined);
  settings.prepare('DELETE FROM settings WHERE key=?').run(key);
  assert.equal(codex.readTitle(id, hint).previousRunningTitle, true);
  await handleHookEvent('codex', 'Stop', { session_id: id, last_assistant_message: '完成' }, assert.fail);
  assert.equal(codex.readTitle(id).rawTitle, `✅ ${core}`);
  assert.equal(getSessionRecord('codex', id).locked, false);
});

test('a verified Codex Desktop title escapes a legacy lock, while an explicit manual lock remains protected', async context => {
  const { listAllSessions, scanOutdatedTitles } = await import('../src/engine.mjs');
  const { getSessionRecord, loadConfig, saveConfig, upsertSessionRecord } = await import('../src/config.mjs');
  const previousConfig = loadConfig();
  const local = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = home;
  const settings = new DatabaseSync(path.join(codex.CODEX_DIR, '.codex-global-state.sqlite'));
  context.after(() => {
    saveConfig(previousConfig);
    settings.close();
    if (local === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = local;
  });
  settings.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)');
  database.exec('DROP TABLE IF EXISTS threads; CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, first_user_message TEXT, created_at_ms INTEGER, rollout_path TEXT)');

  saveConfig({ enabled: true, protectionMode: 'strict', titleStyle: 'keywords',
    llm: { enabled: true, baseUrl: 'https://mock.invalid', apiKey: '' } });
  const sessionId = '01a27452-54ab-7e33-a72a-333333333333';
  const createdAt = Number.parseInt(sessionId.replaceAll('-', '').slice(0, 12), 16);
  const indexedAt = createdAt + 30000;
  const updatedAt = new Date(indexedAt).toISOString();
  const native = 'Check the connection pool';
  const file = transcript('legacy-desktop-lock.jsonl', [{ type: 'session_meta', payload: { id: sessionId, originator: 'Codex Desktop' } }]);
  database.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run(sessionId, native, '排查连接池故障', createdAt + 6 * 3600000, file);
  fs.mkdirSync(path.dirname(codex.CODEX_INDEX_PATH), { recursive: true });
  fs.appendFileSync(codex.CODEX_INDEX_PATH, JSON.stringify({ id: sessionId, thread_name: native, updated_at: updatedAt }) + '\n');
  const logFolder = path.join(home, 'Packages', 'OpenAI.Codex_2p2nqsd0c76g0', 'LocalCache', 'Local', 'Codex', 'Logs',
    ...updatedAt.slice(0, 10).split('-'));
  fs.mkdirSync(logFolder, { recursive: true });
  const instance = 'codex-desktop-11112222-3333-4444-8888-555566667777';
  const generatedAt = new Date(indexedAt - 15).toISOString();
  const writtenAt = new Date(indexedAt + 4).toISOString();
  fs.writeFileSync(path.join(logFolder, instance + '-100-t0-i1-000022-0.log'),
    `${generatedAt} info [ephemeral-generation] ephemeral_generation_token_usage feature=thread_title status=success totalTokens=30\n`);
  fs.writeFileSync(path.join(logFolder, instance + '-200-t0-i1-000121-0.log'),
    `${writtenAt} info [AppServerConnection] response_routed conversationId=${sessionId} durationMs=11 errorCode=null method=thread/name/set originWebcontentsId=null queueWaitMs=0\n`);
  upsertSessionRecord('codex', sessionId, { locked: true, status: 'done' });

  const [automatic] = await listAllSessions({ agent: 'codex', limit: 0 });
  assert.equal(automatic.titleSource, 'automatic');
  assert.equal(automatic.locked, false);
  assert.equal(automatic.lockReason, '');
  const full = await scanOutdatedTitles({ agent: 'codex', full: true });
  assert.deepEqual(full.items.map(item => item.sessionId), [sessionId]);
  assert.equal(full.counts.protected, 0);

  const compressed = transcript('compressed-legacy.jsonl.zst', [{ type: 'session_meta', payload: { id: sessionId, originator: 'Codex Desktop' } }]);
  const current = `✅ ${native}`;
  database.prepare('UPDATE threads SET name=?, rollout_path=? WHERE id=?').run(current, compressed.slice(0, -4), sessionId);
  fs.appendFileSync(codex.CODEX_INDEX_PATH, JSON.stringify({ id: sessionId, thread_name: current, updated_at: new Date(indexedAt + 3600000) }) + '\n');
  upsertSessionRecord('codex', sessionId, { locked: true, llmTitledTurn: 1, turnCount: 4, lastHookAt: Date.now(),
    lastWrittenCore: native, coreTitle: native, lastWrittenTitle: current });
  const [resumed] = await listAllSessions({ agent: 'codex', limit: 0 });
  assert.equal(resumed.nativeTitle, true);
  assert.equal(resumed.locked, false);
  const { backfillSessions, restoreSnapshot } = await import('../src/engine.mjs');
  context.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    keyword: '数据库', summaries: { standard: '排查连接池' }, state: 'done', keepTitle: false,
  }) } }] }));
  const batch = await backfillSessions({ agent: 'codex', full: true, dryRun: false, sessionIds: [sessionId] });
  assert.equal(batch.succeeded, 1);
  assert.equal(getSessionRecord('codex', sessionId).locked, false);
  assert.equal((await restoreSnapshot(batch.snapshotPath)).restored, 1);
  assert.equal(codex.readTitle(sessionId).rawTitle, current);

  upsertSessionRecord('codex', sessionId, { locked: true, manualAt: Date.now() });
  assert.equal(getSessionRecord('codex', sessionId).locked, true);
  const manual = await scanOutdatedTitles({ agent: 'codex', full: true });
  assert.deepEqual(manual.items, []);
  assert.deepEqual(manual.protectedItems.map(item => item.sessionId), [sessionId]);
});
