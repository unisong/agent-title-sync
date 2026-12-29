import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmp = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(tmp, 'ats-protection-'));
const originalEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex') });
after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  assert.equal(path.dirname(fs.realpathSync(home)), tmp);
  fs.rmSync(home, { recursive: true, force: true });
});

const config = await import('../src/config.mjs');
assert.equal(config.DATA_DIR, path.join(home, '.agent-title-sync'));
const { ADAPTERS } = await import('../src/adapters/index.mjs');
const { handleHookEvent, runAsyncWorker, renameSession, lockSession, regenerateSingleSession, applyRegeneratedTitle, backfillSessions, getDesktopSync,
  restyleSessions, scanOutdatedTitles, applyBackfillPreview, restoreSnapshot, listAllSessions, getSessionHistory,
  restoreSessionTitle } = await import('../src/engine.mjs');
const { parseTitlePrefix } = await import('../src/title-utils.mjs');
config.saveConfig({ llm: { enabled: true, baseUrl: 'https://mock.invalid', apiKey: '' } });

function mockCodexAdapter(context, title) {
  const thread = { agent: 'codex', id: context.name, title, titleSource: 'unknown' };
  const original = ADAPTERS.codex;
  context.after(() => { ADAPTERS.codex = original; });
  ADAPTERS.codex = {
    listSessions: async () => [{ ...thread }],
    readContext: async () => ({ rawTitle: thread.title, titleSource: thread.titleSource, userMessages: ['你好哦'], assistantMessage: '已完成' }),
    writeTitle: async (id, next) => {
      assert.equal(id, thread.id);
      thread.title = next;
      return { ok: true };
    },
  };
  return thread;
}

function mockThread(context, title, duringGeneration = () => {}) {
  const thread = mockCodexAdapter(context, title);
  context.mock.method(globalThis, 'fetch', async () => {
    duringGeneration(thread);
    const content = JSON.stringify({ title: '问候交流', state: 'done', keepTitle: false });
    return Response.json({ choices: [{ message: { content } }] });
  });
  return thread;
}

function seedWorker(thread) {
  const coreTitle = '旧标题';
  config.upsertSessionRecord('codex', thread.id, {
    coreTitle, lastWrittenCore: coreTitle, lastWrittenTitle: `⏳ ${coreTitle}`, turnCount: 2, firstStopDone: true,
  });
  return { agent: 'codex', sessionId: thread.id, coreTitle, mode: 'refine', event: 'stop', status: 'done' };
}

for (const title of ['账本', 'Project Atlas']) {
  test(`automatic refinement preserves external rename: ${title}`, async context => {
    const thread = mockThread(context, title);
    await runAsyncWorker(seedWorker(thread));
    assert.equal(thread.title, `✅ ${title}`);
    assert.equal(config.getSessionRecord('codex', thread.id).locked, true);
  });
}

test('status-only worker reads a newer title even after locking', async context => {
  const thread = mockThread(context, '⏳ 旧标题');
  const worker = seedWorker(thread);
  await lockSession('codex', thread.id, true);
  thread.title = 'FPGA';
  await runAsyncWorker({ ...worker, mode: 'apply-only', event: 'wait', status: 'waiting' });
  assert.equal(thread.title, '⏸️ FPGA');
  assert.equal(config.getSessionRecord('codex', thread.id).locked, true);
});

test('manual punctuation, spacing and length survive status changes and AI regeneration until unlock', async context => {
  const thread = mockThread(context, '');
  const name = '【#FPGA  v2.3 — 这个自定义的长期项目名称必须完整保留不截断！】';
  await renameSession('codex', thread.id, name, { status: 'done' });
  assert.equal(thread.title, `✅ ${name}`);
  await renameSession('codex', thread.id, '', { status: 'waiting' });
  assert.equal(thread.title, `⏸️ ${name}`);
  await regenerateSingleSession('codex', thread.id);
  assert.equal(parseTitlePrefix(thread.title).coreTitle, name);
  await lockSession('codex', thread.id, false);
  await regenerateSingleSession('codex', thread.id);
  assert.equal(thread.title, '⏸️ 问候交流');
});

test('an external rename during model generation wins over the pending response', async context => {
  const thread = mockThread(context, '⏳ 旧标题', live => { live.title = 'Atlas!'; });
  const worker = seedWorker(thread);
  config.upsertSessionRecord('codex', thread.id, { turnCount: 3 });
  await runAsyncWorker(worker);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  assert.equal(parseTitlePrefix(thread.title).coreTitle, 'Atlas!');
  assert.equal(config.getSessionRecord('codex', thread.id).llmTitledTurn, 0);
  assert.equal(config.listTitleHistory('codex', thread.id).some(item => item.source === 'model'), false);
});

test('a client manual rename that only removes the status marker is protected until unlock', async context => {
  const thread = mockThread(context, '⏳ 旧标题', live => {
    if (live.titleSource !== 'manual') {
      live.title = '旧标题';
      live.titleSource = 'manual';
    }
  });
  const worker = seedWorker(thread);
  config.upsertSessionRecord('codex', thread.id, { turnCount: 3 });
  await runAsyncWorker(worker);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  assert.equal(thread.title, '✅ 旧标题');
  assert.equal(config.getSessionRecord('codex', thread.id).locked, true);
  assert.equal(config.getSessionRecord('codex', thread.id).lockSource, 'manual');
  thread.title = '旧标题';
  assert.equal((await lockSession('codex', thread.id, false)).ok, true);
  assert.equal((await regenerateSingleSession('codex', thread.id)).ok, true);
  assert.equal(parseTitlePrefix(thread.title).coreTitle, '问候交流');
  assert.equal((await listAllSessions({ agent: 'codex' }))[0].locked, false);
});

test('a session without a model title forces generation on a later turn instead of keeping the fallback', async context => {
  const thread = mockThread(context, '⏳ 旧标题');
  globalThis.fetch.mock.mockImplementation(async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    titles: { standard: '后续轮次生成的标题' }, state: 'done', keepTitle: true,
  }) } }] }));
  const worker = seedWorker(thread);
  config.upsertSessionRecord('codex', thread.id, { turnCount: 3 });
  await runAsyncWorker(worker);
  const saved = config.getSessionRecord('codex', thread.id);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  assert.equal(parseTitlePrefix(thread.title).coreTitle, '后续轮次生成的标题');
  assert.equal(saved.llmTitledTurn, 3);
  assert.equal(saved.titles.standard, '后续轮次生成的标题');
});

test('history restores a selected body under the current marker and rejects stale, foreign and fully locked versions', async context => {
  const thread = mockThread(context, '外部改名');
  seedWorker(thread);
  const id = thread.id;
  const original = '✅ 原文  #A · 带标记的手动标题！';
  await renameSession('codex', id, original, { status: 'done' });
  await renameSession('codex', id, '', { status: 'waiting' });
  await renameSession('codex', id, '现在的名称');
  const history = await getSessionHistory('codex', id);
  assert.deepEqual(history.items.map(item => item.coreTitle), ['现在的名称', original, '外部改名', '旧标题']);
  assert.equal(history.items[0].restorable, false);
  const request = { id: history.items[1].id, expectedTitle: history.currentTitle, eventId: history.eventId };
  assert.equal((await restoreSessionTitle('codex', 'different', request)).ok, false);
  assert.equal((await restoreSessionTitle('codex', id, { ...request, eventId: 'stale' })).ok, false);
  thread.title = '临时手改';
  assert.equal((await restoreSessionTitle('codex', id, request)).ok, false);
  assert.equal(thread.title, '临时手改');
  thread.title = request.expectedTitle;
  const applied = await restoreSessionTitle('codex', id, request);
  assert.equal(applied.title, `⏸️ ${original}`);
  assert.equal(applied.locked, true);
  assert.equal(config.listTitleHistory('codex', id)[0].source, 'restore');
  await lockSession('codex', id, true, true);
  const locked = await getSessionHistory('codex', id);
  assert.ok(locked.items.every(item => !item.restorable));
  assert.equal((await restoreSessionTitle('codex', id, { id: history.items[0].id, eventId: locked.eventId, expectedTitle: locked.currentTitle })).ok, false);
  assert.equal(thread.title, `⏸️ ${original}`);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('older log entries require successful writes and the original session, and merge progress changes', async context => {
  const thread = mockThread(context, '⏳ 旧标题');
  seedWorker(thread);
  for (const [title, ok] of [['✅ 可恢复', true], ['⏳ 可恢复', true], ['❌ 失败', false]]) {
    config.appendEventLog({ ts: '2024-01-01T00:00:00.000Z', agent: 'codex', sessionId: thread.id, action: 'llm', ok, title });
  }
  const history = await getSessionHistory('codex', thread.id);
  assert.deepEqual(history.items.map(item => item.coreTitle), ['旧标题', '可恢复']);
  const request = { id: history.items[1].id, eventId: history.eventId, expectedTitle: history.currentTitle, lock: false };
  assert.match(request.id, /^legacy-/);
  assert.equal((await restoreSessionTitle('codex', 'other-thread', request)).ok, false);
  assert.equal((await restoreSessionTitle('codex', thread.id, request)).locked, false);
  assert.equal(thread.title, '⏳ 可恢复');
  assert.equal((await getSessionHistory('codex', thread.id)).items[0].source, 'restore');
});

test('directory aliases can be changed or removed without a model, including old titles without cached variants', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  const coreTitle = '原名 · 更新原名文档';
  const thread = mockThread(context, `✅ ${coreTitle}`);
  thread.cwd = 'F:\\Projects\\Toolkit\\src';
  config.upsertSessionRecord('codex', thread.id, { coreTitle, lastWrittenCore: coreTitle, lastWrittenTitle: thread.title,
    status: 'done', llmTitledTurn: 1, titleRule: 'older', locked: false });
  config.updateConfig({ titleStyle: 'keywords', projectAliases: [
    { project: 'F:/projects', alias: '父目录' }, { project: '原名', alias: '按名称' }, { project: 'F:/Projects/Toolkit/', alias: '工具' },
  ] });
  const preview = await restyleSessions({ agent: 'codex' });
  assert.equal(preview.items[0].newTitle, '✅ 工具 • 更新原名文档');
  config.updateConfig({ projectAliases: [{ project: '原名', alias: '新简称' }] });
  assert.equal((await applyBackfillPreview(preview.items)).skipped, 1);
  assert.equal((await restyleSessions({ agent: 'codex', apply: true })).succeeded, 1);
  assert.equal(thread.title, '✅ 新简称 • 更新原名文档');
  assert.equal((await listAllSessions({ agent: 'codex', query: '新简称 • 更新' })).length, 1);
  config.updateConfig({ projectAliases: [] });
  await restyleSessions({ agent: 'codex', apply: true });
  assert.equal(thread.title, '✅ 原名 • 更新原名文档');
  await renameSession('codex', thread.id, coreTitle);
  config.updateConfig({ projectAliases: [{ project: '原名', alias: '另一简称' }] });
  assert.equal((await restyleSessions({ agent: 'codex', apply: true })).processed, 0);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('style-only restyling changes legacy keyword separators without calling the model', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  const coreTitle = '数据库 · 修复连接池超时';
  const thread = mockThread(context, `✅ ${coreTitle}`);
  config.upsertSessionRecord('codex', thread.id, {
    coreTitle, lastWrittenCore: coreTitle, lastWrittenTitle: thread.title, status: 'done', locked: false,
    titleStyle: 'keywords', titleLanguage: 'zh-CN', llmTitledTurn: 1, titleRule: 'legacy-rule',
    titles: { short: '数据库 · 查超时', standard: coreTitle, detailed: '数据库 · 排查连接池超时' },
  });
  config.updateConfig({ titleStyle: 'keywords', keywordSeparator: '│' });
  const preview = await restyleSessions({ agent: 'codex' });
  assert.equal(preview.items[0].newTitle, '✅ 数据库 │ 修复连接池超时');
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  const applied = await restyleSessions({ agent: 'codex', apply: true });
  assert.equal(applied.succeeded, 1);
  assert.equal(thread.title, '✅ 数据库 │ 修复连接池超时');
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('a transient first Codex title failure retries once without changing the saved timeout', async context => {
  const thread = mockThread(context, '⏳ 旧标题');
  const worker = seedWorker(thread);
  const timeout = config.loadConfig().llm.timeoutMs;
  config.upsertSessionRecord('codex', thread.id, { turnCount: 1, eventId: 'first' });
  globalThis.fetch.mock.mockImplementationOnce(async () => ({
    ok: true, json: async () => { throw new DOMException('response interrupted', 'AbortError'); },
  }));
  await runAsyncWorker({ ...worker, eventId: 'first' });
  assert.equal(globalThis.fetch.mock.callCount(), 2);
  assert.equal(thread.title, '✅ 问候交流');
  assert.equal(config.getSessionRecord('codex', thread.id).llmTitledTurn, 1);
  assert.equal(config.loadConfig().llm.timeoutMs, timeout);
});

for (const change of ['repeated failure', 'manual rename', 'new turn']) {
  test(`first Codex title retry stops after ${change}`, async context => {
    const thread = mockThread(context, '⏳ 旧标题');
    const worker = seedWorker(thread);
    config.upsertSessionRecord('codex', thread.id, { turnCount: 1, eventId: 'first' });
    globalThis.fetch.mock.mockImplementation(async () => {
      if (change === 'manual rename') thread.title = '我的名字';
      if (change === 'new turn') config.upsertSessionRecord('codex', thread.id, { turnCount: 2, eventId: 'next' });
      return new Response(null, { status: 503 });
    });
    await runAsyncWorker({ ...worker, eventId: 'first' });
    assert.equal(globalThis.fetch.mock.callCount(), change === 'repeated failure' ? 2 : 1);
    assert.equal(config.getSessionRecord('codex', thread.id).llmTitledTurn, 0);
    if (change === 'manual rename') assert.equal(thread.title, '✅ 我的名字');
    if (change === 'new turn') assert.equal(thread.title, '⏳ 旧标题');
  });
}

test('a second-turn side question cannot trigger a new title even after an earlier fallback', async context => {
  const thread = mockThread(context, '⏳ 旧标题');
  await runAsyncWorker(seedWorker(thread));
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  assert.equal(thread.title, '✅ 旧标题');
});

test('switching to manual protection while the model is running cancels its write', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  const thread = mockThread(context, '⏳ 旧标题', () => config.updateConfig({ protectionMode: 'manual' }));
  const worker = seedWorker(thread);
  config.upsertSessionRecord('codex', thread.id, { turnCount: 3 });
  await runAsyncWorker(worker);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  assert.equal(thread.title, '⏳ 旧标题');
});

test('greetings postpone the first real task, duplicate starts and delayed permissions cannot reopen it', async context => {
  const thread = mockThread(context, '');
  const jobs = [];
  const invoke = (event, turn, prompt) => handleHookEvent('codex', event, {
    session_id: thread.id, prompt, turn_id: turn, last_assistant_message: '请验收',
  }, job => jobs.push(job));
  await invoke('UserPromptSubmit', 'a', '你好哦');
  await invoke('Stop', 'a');
  assert.equal(jobs.length, 0);
  await invoke('UserPromptSubmit', 'b', '修复登录异常');
  assert.equal(thread.title, '⏳ 修复登录异常');
  assert.equal(jobs[0].canRename, true);
  assert.equal(jobs[0].turnCount, 1);
  await invoke('Stop', 'b');
  await invoke('UserPromptSubmit', 'b', '重复触发');
  await invoke('PermissionRequest', 'b');
  assert.equal(thread.title, '📋 修复登录异常');
  assert.equal((await listAllSessions({ agent: 'codex', status: 'review' })).length, 1);
  assert.equal(config.getSessionRecord('codex', thread.id).turnCount, 1);
});

function mockInitialAntigravity(context, { userMessages = ['修复首轮标题格式'], duringGeneration = () => {} } = {}) {
  const session = {
    id: `agy-${context.name}`,
    title: 'Antigravity 自动标题',
    titleSource: 'unknown',
    createdAt: Date.now() - 1000,
    userMessages,
  };
  const original = ADAPTERS.antigravity;
  context.after(() => { ADAPTERS.antigravity = original; });
  ADAPTERS.antigravity = {
    listSessions: async () => [{ agent: 'antigravity', id: session.id, title: session.title }],
    readTitle: async () => ({ rawTitle: session.title, titleSource: session.titleSource, createdAt: session.createdAt }),
    readContext: async () => ({
      sessionId: session.id,
      rawTitle: session.title,
      titleSource: session.titleSource,
      createdAt: session.createdAt,
      userMessages: [...session.userMessages],
      assistantMessage: '正在处理',
      runState: 'RUN_STATE_RUNNING',
      cwd: 'F:/Project',
      transcriptPath: '',
    }),
    writeTitle: async (id, next, hint = {}) => {
      assert.equal(id, session.id);
      if (hint.expectedTitle !== undefined && session.title !== hint.expectedTitle) {
        return { ok: false, titleChanged: true, error: 'Title changed before write' };
      }
      session.title = next;
      return { ok: true };
    },
  };
  context.mock.method(globalThis, 'fetch', async () => {
    duringGeneration(session);
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      keyword: 'Agent Title Sync',
      summaries: { short: '修复标题格式', standard: '修复 Antigravity 首轮标题格式', detailed: '修复 Antigravity 首轮标题格式并验证手动改名保护' },
      keepTitle: false,
      state: 'done',
    }) } }] });
  });
  return session;
}

test('first Antigravity automatic title follows the selected keyword format', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', keywordSeparator: '•' });
  const session = mockInitialAntigravity(context);
  const jobs = [];
  await handleHookEvent('antigravity', 'PreInvocation', {
    conversationId: session.id, invocationNum: 0, prompt: session.userMessages[0],
  }, job => jobs.push(job));
  assert.equal(jobs.length, 1);
  await runAsyncWorker(jobs[0]);
  assert.equal(session.title, '⏳ Agent Title Sync • 修复 Antigravity 首轮标题格式');
  const record = config.getSessionRecord('antigravity', session.id);
  assert.equal(record.locked, false);
  assert.equal(record.initialTitlePending, false);
  assert.equal(record.titleStyle, 'keywords');
});

test('first Antigravity title generation preserves a manual rename made while the model runs', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', keywordSeparator: '•' });
  const manualTitle = '我手动设置的名称';
  const session = mockInitialAntigravity(context, { duringGeneration: live => { live.title = manualTitle; } });
  const jobs = [];
  await handleHookEvent('antigravity', 'PreInvocation', {
    conversationId: session.id, invocationNum: 0, prompt: session.userMessages[0],
  }, job => jobs.push(job));
  await runAsyncWorker(jobs[0]);
  assert.equal(parseTitlePrefix(session.title).coreTitle, manualTitle);
  assert.equal(config.getSessionRecord('antigravity', session.id).locked, true);
});

test('Antigravity verifies a non-overlapping native name without a hook prompt, even across duplicate starts', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict' });
  const session = mockInitialAntigravity(context, { userMessages: ['核实本地客户端为什么未自动命名'] });
  session.title = 'Troubleshooting Native Sessions';
  const adapter = ADAPTERS.antigravity;
  const readContext = adapter.readContext;
  adapter.readContext = async () => ({ ...await readContext(), firstInputAt: session.createdAt - 500 });
  const jobs = [];
  for (const event of ['PreInvocation', 'PreInvocation', 'Stop']) {
    await handleHookEvent('antigravity', event, { conversationId: session.id, invocationNum: 0 }, job => jobs.push(job));
  }
  for (const job of jobs) await runAsyncWorker(job);
  const record = config.getSessionRecord('antigravity', session.id);
  assert.equal(record.locked, false);
  assert.equal(record.llmTitledTurn, 1);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  assert.match(session.title, /^✅ .*修复/);
});

test('Antigravity only recovers an unchanged initial lock with dated, explicit first input and no later edits', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict' });
  const session = mockInitialAntigravity(context);
  session.id = 'fee25b1d-32d9-4778-b8b0-c6201bb6aced';
  session.createdAt = Date.now() - 3600000;
  const { AGY_BRAIN_DIR } = await import('../src/adapters/antigravity.mjs');
  const logs = path.join(AGY_BRAIN_DIR, session.id, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const coreTitle = 'Troubleshooting Native Sessions';
  session.title = '✅ ' + coreTitle;
  const now = Date.now();
  const clock = context.mock.method(Date, 'now', () => session.createdAt + 1400);
  config.upsertSessionRecord('antigravity', session.id, { lastHookAt: Date.now(), turnCount: 1 });
  config.upsertSessionRecord('antigravity', session.id, {
    locked: true, coreTitle, lastWrittenCore: coreTitle, lastWrittenTitle: session.title, turnCount: 4, status: 'done',
  }, undefined, { history: { source: 'fallback', beforeCore: coreTitle, beforeSource: 'unknown' } });
  clock.mock.restore();
  const transcript = path.join(logs, 'transcript.jsonl');
  const input = { source: 'USER_EXPLICIT', step_index: 0, type: 'USER_INPUT', content: session.userMessages[0] };
  const writeInput = at => fs.writeFileSync(transcript, JSON.stringify({ ...input, created_at: new Date(at) }));
  const preview = () => regenerateSingleSession('antigravity', session.id, { apply: false });
  writeInput(now);
  assert.equal((await preview()).skipped, true);
  writeInput(session.createdAt);
  session.title = '改过的名字';
  assert.equal((await preview()).skipped, true);
  session.title = '✅ ' + coreTitle;
  const candidate = await preview();
  assert.equal(candidate.ok, true);
  await lockSession('antigravity', session.id, true);
  assert.equal((await applyRegeneratedTitle(candidate)).skipped, true);
  assert.equal((await preview()).skipped, true);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
});

test('Antigravity keeps an unknown title locked when the first event already contains multiple user messages', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', keywordSeparator: '•' });
  const session = mockInitialAntigravity(context, { userMessages: ['第一条消息', '第二条消息'] });
  const jobs = [];
  await handleHookEvent('antigravity', 'PreInvocation', {
    conversationId: session.id, invocationNum: 0, prompt: '第二条消息',
  }, job => jobs.push(job));
  await runAsyncWorker(jobs[0]);
  assert.equal(parseTitlePrefix(session.title).coreTitle, 'Antigravity 自动标题');
  assert.equal(config.getSessionRecord('antigravity', session.id).locked, true);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('Antigravity keeps an unknown title locked when the hook prompt does not match the first message', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', keywordSeparator: '•' });
  const session = mockInitialAntigravity(context);
  const jobs = [];
  await handleHookEvent('antigravity', 'PreInvocation', {
    conversationId: session.id, invocationNum: 0, prompt: '另一个会话的提示',
  }, job => jobs.push(job));
  await runAsyncWorker(jobs[0]);
  assert.equal(parseTitlePrefix(session.title).coreTitle, 'Antigravity 自动标题');
  assert.equal(config.getSessionRecord('antigravity', session.id).locked, true);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('Antigravity keeps an old unknown title locked', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', keywordSeparator: '•' });
  const session = mockInitialAntigravity(context);
  session.createdAt = Date.now() - 60 * 1000;
  const jobs = [];
  await handleHookEvent('antigravity', 'PreInvocation', {
    conversationId: session.id, invocationNum: 0, prompt: session.userMessages[0],
  }, job => jobs.push(job));
  await runAsyncWorker(jobs[0]);
  assert.equal(parseTitlePrefix(session.title).coreTitle, 'Antigravity 自动标题');
  assert.equal(config.getSessionRecord('antigravity', session.id).locked, true);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  const [row] = await listAllSessions({ agent: 'antigravity' });
  assert.equal(row.titleOrigin, 'unknown');
  assert.equal(row.lockReason, '标题来源未知');
});

async function runAntigravityTranscript(context, messages, hookPrompt, { stopFirst = false, delayMs = 0 } = {}) {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', keywordSeparator: '•' });
  config.saveAgyEndpoint('127.0.0.1:12345', 'mock');
  const id = context.name;
  const transcriptPath = path.join(home, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, messages.map(content => JSON.stringify({ type: 'USER_INPUT', content })).join('\n'));
  const conversation = {
    id, metadata: { createTime: new Date().toISOString() },
    annotations: { title: '示例站点的开发者计划' }, state: { summary: '查询示例站点' },
  };
  let generations = 0;
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/GetConversation')) return Response.json({ conversation });
    if (url.endsWith('/UpdateConversation')) {
      conversation.annotations = JSON.parse(options.body).annotations;
      return Response.json({});
    }
    generations++;
    const content = JSON.stringify({ keyword: '示例站点', summaries: {
      short: '查询规则', standard: '核实开发者计划规则', detailed: '核实开发者计划规则与使用建议',
    }, keepTitle: false, state: 'done' });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const jobs = [];
  const payload = { conversationId: id, transcriptPath, invocationNum: 0 };
  await handleHookEvent('antigravity', 'PreInvocation', { ...payload, last_user_input: hookPrompt }, job => jobs.push(job));
  if (delayMs) {
    const now = Date.now();
    context.mock.method(Date, 'now', () => now + delayMs);
  }
  if (stopFirst) await handleHookEvent('antigravity', 'Stop', payload, job => jobs.push(job));
  for (const job of jobs) await runAsyncWorker(job);
  return { title: conversation.annotations.title, generations, record: config.getSessionRecord('antigravity', id) };
}

test('Antigravity counts a multiline transcript and its normalized hook as a single first input', async context => {
  const input = '查询示例站点\r\n开发者计划的规则\n有哪些使用技巧？';
  const message = '<USER_REQUEST>' + input + '</USER_REQUEST><ADDITIONAL_METADATA>metadata</ADDITIONAL_METADATA>';
  const result = await runAntigravityTranscript(context, [message], input);
  assert.equal(result.title, '⏳ 示例站点 • 核实开发者计划规则');
  assert.equal(result.generations, 1);
  assert.equal(result.record.locked, false);
});

test('Antigravity checks the complete first input even with image wrappers and a truncated worker prompt', async context => {
  const input = '查询示例站点 ' + '开发者计划规则'.repeat(510) + ' 末尾';
  const result = await runAntigravityTranscript(context, [input + '<image name="sample">preview</image>'], input);
  assert.equal(result.title, '⏳ 示例站点 • 核实开发者计划规则');
  assert.equal(result.record.llmTitledTurn, 1);
});

test('Antigravity protects distinct long inputs with matching prefixes when Stop overtakes the first worker', async context => {
  const prefix = '查询示例站点 ' + '开发者计划规则'.repeat(510);
  const result = await runAntigravityTranscript(context, [prefix + '甲'], prefix + '乙', { stopFirst: true });
  assert.equal(result.record.locked, true);
  assert.equal(result.generations, 0);
});

test('Antigravity preserves two real user messages even when both normalize to the same text', async context => {
  const message = '查询示例站点\n开发者计划规则';
  const result = await runAntigravityTranscript(context, [message, message], message);
  assert.equal(result.record.locked, true);
  assert.equal(result.generations, 0);
});

test('Antigravity verifies the original input when the same first title survives a delayed Stop', async context => {
  const input = '查询示例站点\n开发者计划规则';
  const result = await runAntigravityTranscript(context, [input], input, { stopFirst: true, delayMs: 45000 });
  assert.equal(result.title, '✅ 示例站点 • 核实开发者计划规则');
  assert.equal(result.record.locked, false);
  assert.equal(result.generations, 1);
});

test('Antigravity Stop without a transcript keeps the native title and publishes the terminal status', async context => {
  const result = await runAntigravityTranscript(context, [], '查询示例站点', { stopFirst: true });
  context.after(() => config.upsertSessionRecord('antigravity', result.record.sessionId, { pendingTitleRetry: undefined }));
  assert.equal(result.title, '✅ 示例站点的开发者计划');
  assert.equal(result.generations, 0);
  assert.equal(result.record.deferredInput.core, '示例站点的开发者计划');
  assert.equal(result.record.pendingTitleRetry.attempts, 0);
});

test('a deferred Antigravity title retries outside configured turns only after verifying the original prompt', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', llm: { retitleOnTurns: [1] } });
  const session = mockInitialAntigravity(context);
  session.id = '59bda403-28c0-49b7-b108-70e33b8ede50';
  const coreTitle = 'Inspect Client Naming';
  session.title = '✅ ' + coreTitle;
  const { AGY_BRAIN_DIR } = await import('../src/adapters/antigravity.mjs');
  const logs = path.join(AGY_BRAIN_DIR, session.id, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const { createHash } = await import('node:crypto');
  const expected = createHash('sha256').update(session.userMessages[0]).digest('hex');
  config.upsertSessionRecord('antigravity', session.id, {
    locked: true, lockSource: 'unknown', coreTitle, lastWrittenCore: coreTitle, lastWrittenTitle: session.title,
    lastHookAt: Date.now(), turnCount: 1, status: 'done',
    deferredInput: { expected, core: coreTitle, createdAt: session.createdAt, observedAt: Date.now() },
  });
  const writeInput = content => fs.writeFileSync(path.join(logs, 'transcript.jsonl'), JSON.stringify({
    source: 'USER_EXPLICIT', step_index: 0, type: 'USER_INPUT', content, created_at: new Date(session.createdAt),
  }));
  writeInput('别的输入');
  assert.equal((await regenerateSingleSession('antigravity', session.id, { apply: false })).skipped, true);
  writeInput(session.userMessages[0]);
  const jobs = [];
  await handleHookEvent('antigravity', 'PreInvocation', { conversationId: session.id, invocationNum: 0 }, job => jobs.push(job));
  assert.equal(jobs[0].canRename, true);
  await runAsyncWorker(jobs[0]);
  const record = config.getSessionRecord('antigravity', session.id);
  assert.equal(record.llmTitledTurn, 2);
  assert.equal(record.locked, false);
  assert.equal(record.deferredInput, undefined);
  assert.equal(record.nativeTitlePending, undefined);
});

test('a deferred Antigravity title verified by a later status update still triggers generation', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', llm: { retitleOnTurns: [1] } });
  const session = mockInitialAntigravity(context);
  session.id = '91fabeb1-c206-4924-beb9-47386e1a8814';
  const coreTitle = 'Inspect Client Naming';
  session.title = '✅ ' + coreTitle;
  const { AGY_BRAIN_DIR } = await import('../src/adapters/antigravity.mjs');
  const logs = path.join(AGY_BRAIN_DIR, session.id, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  config.upsertSessionRecord('antigravity', session.id, {
    locked: true, lockSource: 'pending', coreTitle, lastWrittenCore: coreTitle, lastWrittenTitle: session.title,
    lastHookAt: Date.now(), turnCount: 1, status: 'done',
    deferredInput: { core: coreTitle, createdAt: session.createdAt, observedAt: Date.now() },
  });
  const jobs = [];
  await handleHookEvent('antigravity', 'PreInvocation', { conversationId: session.id, invocationNum: 0, prompt: '继续处理' }, job => jobs.push(job));
  await runAsyncWorker(jobs[0]);
  assert.equal(config.getSessionRecord('antigravity', session.id).locked, true);
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), JSON.stringify({
    source: 'USER_EXPLICIT', step_index: 0, type: 'USER_INPUT', content: session.userMessages[0], created_at: new Date(session.createdAt),
  }));
  await handleHookEvent('antigravity', 'Stop', {
    conversationId: session.id, last_assistant_message: '首轮排查已经完成', last_user_input: '继续处理',
  }, job => jobs.push(job));
  await runAsyncWorker(jobs[1]);
  const record = config.getSessionRecord('antigravity', session.id);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  assert.equal(record.locked, false);
  assert.equal(record.nativeTitlePending, undefined);
  assert.equal(record.llmTitledTurn, 2);
  assert.match(parseTitlePrefix(session.title).coreTitle, /修复 Antigravity 首轮标题格式/);
});

for (const age of [1000, 60000]) {
  test('Antigravity rechecks creation time after the first client read fails, age ' + age, async context => {
    const settings = config.loadConfig();
    context.after(() => config.saveConfig(settings));
    config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', keywordSeparator: '•' });
    const prompt = '修复首轮标题格式';
    const session = mockInitialAntigravity(context);
    session.createdAt = Date.now() - age;
    const adapter = ADAPTERS.antigravity;
    const readTitle = adapter.readTitle;
    adapter.readTitle = async () => { throw new Error('Conversation not ready'); };
    const jobs = [];
    await handleHookEvent('antigravity', 'PreInvocation', { conversationId: session.id, invocationNum: 0, prompt }, job => jobs.push(job));
    adapter.readTitle = readTitle;
    await runAsyncWorker(jobs[0]);
    const fresh = age === 1000;
    assert.equal(session.title, fresh ? '⏳ Agent Title Sync • 修复 Antigravity 首轮标题格式' : '⏳ Antigravity 自动标题');
    assert.equal(config.getSessionRecord('antigravity', session.id).locked, !fresh);
    assert.equal(globalThis.fetch.mock.callCount(), fresh ? 1 : 0);
  });
}

test('Antigravity preserves a related manual rename while waiting for the transcript', async context => {
  const prompt = '查询示例站点开发者计划规则';
  const session = mockAntigravityInitialRace(context, { initialTitle: '', initialSource: 'automatic', prompt });
  const adapter = ADAPTERS.antigravity;
  const readContext = adapter.readContext;
  let reads = 0;
  adapter.readContext = async () => {
    reads++;
    session.titleSource = 'unknown';
    session.title = reads === 1 ? '示例站点开发者计划' : '示例站点私人笔记';
    session.userMessages = reads === 1 ? [] : [prompt];
    return readContext();
  };
  const jobs = [];
  await handleHookEvent('antigravity', 'PreInvocation', { conversationId: session.id, invocationNum: 0, prompt }, job => jobs.push(job));
  await runAsyncWorker(jobs[0]);
  assert.equal(session.title, '⏳ 示例站点私人笔记');
  assert.equal(config.getSessionRecord('antigravity', session.id).locked, true);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('Antigravity Stop only treats explicit terminal errors as failures', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ protectionMode: 'strict' });
  const run = async (sessionId, reason, error) => {
    config.upsertSessionRecord('antigravity', sessionId, {
      coreTitle: '任务', lastWrittenCore: '任务', lastWrittenTitle: '⏳ 任务',
      status: 'running', turnCount: 1, eventId: 'seed', locked: false,
    });
    await handleHookEvent('antigravity', 'Stop', {
      conversationId: sessionId, terminationReason: reason, error, last_assistant_message: '已完成',
    }, () => {});
    return config.getSessionRecord('antigravity', sessionId);
  };
  assert.equal((await run('agy-stop-no-error', 'NO_ERROR', false)).status, 'done');
  assert.equal((await run('agy-stop-completed', 'completed_without_error', false)).status, 'done');
  assert.equal((await run('agy-stop-canceled', 'USER_CANCELED', false)).statusDetail, 'interrupted');
  assert.equal((await run('agy-stop-error', 'ERROR', true)).status, 'error');
});

test('restyle reuses cached variants and rollback checks the batch, active name and prior lock', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  const thread = mockThread(context, '✅ 原始标题');
  config.updateConfig({ titleLength: 'short', prefixPosition: 'suffix' });
  config.upsertSessionRecord('codex', thread.id, { coreTitle: '原始标题', lastWrittenCore: '原始标题', lastWrittenTitle: thread.title,
    status: 'done', locked: false, titles: { short: '简略', standard: '原始标题' }, titleStyle: 'topic', titleLanguage: 'zh-CN' });
  const preview = await restyleSessions({ agent: 'codex' });
  assert.equal(preview.items[0].newTitle, '简略 ✅');
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  const batch = await applyBackfillPreview(preview.items);
  assert.equal(thread.title, '简略 ✅');
  assert.equal((await restoreSnapshot(batch.snapshotPath)).restored, 1);
  assert.equal(thread.title, '✅ 原始标题');
  assert.deepEqual(config.listTitleHistory('codex', thread.id).map(item => item.source), ['rollback', 'restyle', 'tool']);
  assert.equal(config.getSessionRecord('codex', thread.id).locked, false);
  await lockSession('codex', thread.id, true);
  const locked = await restyleSessions({ agent: 'codex', apply: true });
  assert.equal(thread.title, '原始标题 ✅');
  assert.equal((await restoreSnapshot(locked.snapshotPath)).restored, 1);
  assert.equal(config.getSessionRecord('codex', thread.id).locked, true);
  const next = await restyleSessions({ agent: 'codex', apply: true });
  thread.title = '外部手动改名';
  assert.equal((await restoreSnapshot(next.snapshotPath)).skipped, 1);
  assert.equal(thread.title, '外部手动改名');
});

test('regenerating and restyling a running desktop thread keep its sync turn and refresh all status titles', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleLength: 'standard', titleStyle: 'topic', agents: { codex: { desktopSync: true } } });
  const thread = mockThread(context, '⏳ 原始标题');
  config.upsertSessionRecord('codex', thread.id, { coreTitle: '原始标题', lastWrittenCore: '原始标题', lastWrittenTitle: thread.title,
    status: 'running', eventId: 'start', desktopTurn: 'start', desktopRunningTitles: [thread.title] });
  const titles = { short: '查超时', standard: '排查连接池超时', detailed: '排查连接池超时并验证修复' };
  globalThis.fetch.mock.mockImplementation(async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    titles, state: 'done', keepTitle: false,
  }) } }] }));
  assert.equal((await regenerateSingleSession('codex', thread.id)).ok, true);
  const sync = await getDesktopSync(thread.id);
  assert.equal(sync.eventId, 'start');
  assert.equal(sync.done, `✅ ${titles.standard}`);
  config.updateConfig({ titleLength: 'short' });
  assert.equal((await restyleSessions({ agent: 'codex', apply: true })).succeeded, 1);
  const updated = await getDesktopSync(thread.id);
  assert.equal(updated.eventId, 'start');
  assert.equal(updated.running, thread.title);
  assert.equal(updated.done, `✅ ${titles.short}`);
  assert.deepEqual(config.getSessionRecord('codex', thread.id).desktopRunningTitles, [updated.running]);
});

test('WorkBuddy skips working, archived and deleted sessions even after a batch preview', async context => {
  const directory = path.join(home, '.workbuddy-ai');
  fs.mkdirSync(directory, { recursive: true });
  const database = new DatabaseSync(path.join(directory, 'workbuddy.db'));
  context.after(() => database.close());
  database.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, custom_title TEXT, cwd TEXT, status TEXT, updated_at INTEGER, deleted_at INTEGER)');
  const sessionId = 'workbuddy-compact';
  const original = '✅ Atlas • 修复数据库连接超时';
  database.prepare('INSERT INTO sessions (id, title, custom_title, status) VALUES (?, ?, ?, ?)').run(sessionId, original, original, 'running');
  const hint = { variant: 'workbuddy-ai', expectedTitle: original, full: true };
  const adapter = ADAPTERS.workbuddy;
  assert.equal((await adapter.listSessions())[0].status, 'running');
  assert.equal(adapter.readTitle(sessionId, hint).runState, 'RUN_STATE_RUNNING');
  const update = database.prepare('UPDATE sessions SET status = ?, deleted_at = ? WHERE id = ?');
  const write = () => adapter.writeTitle(sessionId, '✅ Atlas • 修复超时', hint);
  for (const [status, deleted] of [['running', null], ['archived', null], ['completed', 1]]) {
    update.run(status, deleted, sessionId);
    assert.equal((await write()).ok, false);
    const retry = { variant: hint.variant, automaticRetry: true, expectedTitle: original };
    assert.equal((await adapter.writeTitle(sessionId, '✅ 重算', retry)).ok, false);
    if (status !== 'running') assert.equal(adapter.readTitle(sessionId, retry).archived, true);
    assert.equal(adapter.readTitle(sessionId, hint).rawTitle, original);
  }
  update.run('completed', null, sessionId);
  assert.equal((await write()).ok, true);
});

test('historical backfill preserves names of unknown origin', async context => {
  const thread = mockThread(context, 'Atlas');
  await backfillSessions({ agent: 'codex', dryRun: false, onlyNeedsFix: false });
  assert.equal(parseTitlePrefix(thread.title).coreTitle, 'Atlas');
});

test('mixed writes report and log conflicts and failures under the correct client', async context => {
  const thread = mockThread(context, '');
  const original = ADAPTERS.antigravity;
  context.after(() => { ADAPTERS.antigravity = original; });
  ADAPTERS.antigravity = {
    readContext: async id => ({ rawTitle: id === 'edited' ? '用户刚刚修改' : '' }),
    writeTitle: async () => ({ ok: false, error: '写入失败' }),
  };
  const proposed = { oldTitle: '', newTitle: '✅ 新标题', coreTitle: '新标题', status: 'done', ok: true };
  const result = await applyBackfillPreview([
    { ...proposed, agent: 'codex', sessionId: thread.id },
    { ...proposed, agent: 'antigravity', sessionId: 'edited' },
    { ...proposed, agent: 'antigravity', sessionId: 'failed' },
  ]);
  assert.equal(thread.title, proposed.newTitle);
  assert.deepEqual(result.byAgent, {
    codex: { processed: 1, succeeded: 1, skipped: 0, failed: 0 },
    antigravity: { processed: 2, succeeded: 0, skipped: 1, failed: 1 },
  });
  for (const key of ['processed', 'succeeded', 'skipped', 'failed']) {
    assert.equal(result[key], result.byAgent.codex[key] + result.byAgent.antigravity[key]);
  }
  const logs = config.readEventLogs(2);
  assert.equal(logs[0].batchId, config.getSessionRecord('codex', thread.id).batchId);
  assert.equal(logs[0].batchId, logs[1].batchId);
  assert.deepEqual(logs.map(row => [row.agent, row.ok, row.title]), [
    ['antigravity', false, '写入 0/2 条，跳过 1 条，失败 1 条'],
    ['codex', true, '写入 1/1 条，跳过 0 条，失败 0 条'],
  ]);
});

async function legacyThread(context, duringGeneration) {
  const coreTitle = '旧版自动标题';
  const thread = mockThread(context, `✅ ${coreTitle}`, duringGeneration);
  config.upsertSessionRecord('codex', thread.id, {
    coreTitle, lastWrittenCore: coreTitle, lastWrittenTitle: thread.title, status: 'done', turnCount: 1, llmTitledTurn: 1,
  });
  assert.deepEqual((await scanOutdatedTitles({ agent: 'codex' })).items, []);
  config.appendEventLog({ agent: 'codex', sessionId: thread.id, event: 'regenerate', action: 'llm', ok: true, title: thread.title });
  return thread;
}

test('outdated titles update once per writing rule and rollback restores the original', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  const thread = await legacyThread(context);
  const original = thread.title;
  const scan = async () => (await scanOutdatedTitles({ agent: 'codex' })).items;
  const candidates = await scan();
  assert.deepEqual(candidates.map(item => [item.agent, item.sessionId, item.oldTitle]), [['codex', thread.id, original]]);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  const options = { agent: 'codex', outdatedOnly: true, limit: 0, sessionIds: [thread.id] };
  const preview = await backfillSessions({ ...options, dryRun: true });
  assert.equal(preview.succeeded, 1);
  assert.equal(thread.title, original);
  const batch = await applyBackfillPreview(preview.items);
  assert.equal(batch.succeeded, 1);
  assert.equal(thread.title, '✅ 问候交流');
  assert.deepEqual(await scan(), []);
  config.updateConfig({ titleLength: 'short', prefixPosition: 'suffix' });
  assert.deepEqual(await scan(), []);
  assert.equal((await backfillSessions({ ...options, dryRun: false })).processed, 0);
  config.updateConfig({ titleStyle: 'action' });
  assert.equal((await scan()).length, 1);
  config.updateConfig({ titleStyle: settings.titleStyle, llm: { customInstruction: '保留版本号' } });
  assert.equal((await scan()).length, 1);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  config.saveConfig(settings);
  assert.equal((await restoreSnapshot(batch.snapshotPath)).restored, 1);
  assert.equal(thread.title, original);
  assert.equal((await scan()).length, 1);
});

test('outdated updates skip protected, active and status-only titles and respect live edits', async context => {
  const thread = await legacyThread(context, live => { live.title = '手工命名'; });
  const original = thread.title;
  const options = { agent: 'codex', limit: 0, sessionIds: [thread.id] };
  for (const patch of [{ locked: true }, { status: 'running' }, { llmTitledTurn: 0 }]) {
    config.upsertSessionRecord('codex', thread.id, { locked: false, status: 'done', llmTitledTurn: 1, ...patch });
    assert.deepEqual((await scanOutdatedTitles(options)).items, []);
  }
  config.upsertSessionRecord('codex', thread.id, { llmTitledTurn: 1 });
  const update = () => backfillSessions({ ...options, outdatedOnly: true, dryRun: false });
  const readContext = ADAPTERS.codex.readContext;
  ADAPTERS.codex.readContext = async () => ({ rawTitle: thread.title, userMessages: ['  '] });
  await update();
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  assert.equal(thread.title, original);
  ADAPTERS.codex.readContext = readContext;
  await update();
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  assert.equal(thread.title, '手工命名');
  assert.deepEqual((await scanOutdatedTitles(options)).items, []);
  await renameSession('codex', thread.id, '我的项目', { lock: false });
  assert.deepEqual((await scanOutdatedTitles(options)).items, []);
});

test('keyword regeneration previews whole model names, rechecks saved rules, and skips empty transcripts', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', titleLength: 'standard', prefixStyle: 'focus', llm: { maxTitleChars: 26 } });
  const originalTitle = '✅ Magpie配置gemini-4-neon1';
  const thread = mockThread(context, originalTitle);
  config.upsertSessionRecord('codex', thread.id, { lastWrittenTitle: originalTitle, lastWrittenCore: originalTitle.slice(2), status: 'done' });
  const messages = ['请帮我给 Magpie 配置 gemini-4-neon1'];
  ADAPTERS.codex.readContext = async () => ({ rawTitle: thread.title, userMessages: messages });
  globalThis.fetch.mock.mockImplementation(async () => {
    const content = JSON.stringify({ keyword: 'Magpie', keepTitle: false, state: 'done',
      summaries: { short: '配置模型', standard: '配置gemini-4-neon1模型', detailed: '为开发环境配置 gemini-4-neon1' } });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const options = { agent: 'codex', dryRun: true };
  const preview = await backfillSessions(options);
  assert.equal(preview.succeeded, 1);
  assert.equal(preview.items[0].newTitle, 'Magpie • 配置 gemini-4-neon1');
  assert.equal(thread.title, originalTitle);
  config.updateConfig({ titleLength: 'short' });
  assert.equal((await applyBackfillPreview(preview.items)).skipped, 1);
  assert.equal(thread.title, originalTitle);
  config.updateConfig({ titleLength: 'standard' });
  assert.equal((await applyBackfillPreview(preview.items)).succeeded, 1);
  assert.equal(thread.title, preview.items[0].newTitle);
  assert.equal((await backfillSessions(options)).processed, 0);
  messages.length = 0;
  assert.equal((await backfillSessions({ ...options, onlyNeedsFix: false })).skipped, 1);
  assert.equal((await regenerateSingleSession('codex', thread.id)).skipped, true);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  assert.equal(thread.title, preview.items[0].newTitle);
});

test('restoring a native automatic name does not introduce a lock, and empty originals are accounted for', async context => {
  const thread = mockThread(context, 'Login task');
  thread.titleSource = 'automatic';
  const result = await backfillSessions({ agent: 'codex', dryRun: false });
  assert.equal(result.succeeded, 1);
  thread.titleSource = 'manual';
  assert.equal((await restoreSnapshot(result.snapshotPath)).restored, 1);
  assert.equal(thread.title, 'Login task');
  assert.equal((await listAllSessions({ agent: 'codex' }))[0].locked, false);
  const snapshot = path.join(home, 'empty-original.json');
  fs.writeFileSync(snapshot, JSON.stringify({ items: [{ agent: 'codex', sessionId: thread.id, oldTitle: '' }] }));
  const restored = await restoreSnapshot(snapshot);
  assert.equal(restored.skipped, 1);
  assert.match(restored.skippedItems[0].reason, /原名为空/);
});

test('verified Codex Desktop automatic titles bypass stale text locks while manual and full locks stay protected', async context => {
  const previous = config.loadConfig();
  const original = ADAPTERS.codex;
  context.after(() => {
    ADAPTERS.codex = original;
    config.saveConfig(previous);
  });
  config.saveConfig({ enabled: true, protectionMode: 'strict', llm: { enabled: true } });
  const entries = [
    { id: 'desktop-auto', title: 'Codex 自动生成的旧标题', titleSource: 'automatic', desktopPreview: true },
    { id: 'desktop-manual', title: '用户手动命名', titleSource: 'manual' },
    { id: 'desktop-full-lock', title: '完全锁定的标题', titleSource: 'automatic', desktopPreview: true },
  ].map((entry, index) => ({ agent: 'codex', updatedAt: 100 - index, ...entry }));
  config.upsertSessionRecord('codex', 'desktop-auto', { locked: true, lastWrittenTitle: entries[0].title,
    lastWrittenCore: entries[0].title, status: 'done' });
  config.upsertSessionRecord('codex', 'desktop-manual', { locked: true, manualAt: Date.now(),
    lastWrittenTitle: entries[1].title, lastWrittenCore: entries[1].title, status: 'done' });
  config.upsertSessionRecord('codex', 'desktop-full-lock', { locked: true, fullyLocked: true,
    lastWrittenTitle: entries[2].title, lastWrittenCore: entries[2].title, status: 'done' });
  ADAPTERS.codex = { listSessions: async () => entries };

  const listed = await listAllSessions({ agent: 'codex', limit: 0 });
  assert.equal(listed.find(row => row.id === 'desktop-auto').locked, false);
  assert.equal(listed.find(row => row.id === 'desktop-manual').locked, true);
  assert.equal(listed.find(row => row.id === 'desktop-full-lock').locked, true);

  const full = await scanOutdatedTitles({ agent: 'codex', full: true });
  assert.deepEqual(full.items.map(item => item.sessionId), ['desktop-auto']);
  assert.deepEqual(full.protectedItems.map(item => item.sessionId).sort(), ['desktop-full-lock', 'desktop-manual']);
  assert.deepEqual(full.counts, { all: 3, offline: 0, protected: 2, running: 0, excluded: 0 });
});

test('new sessions with only a prompt fallback get a generated title and status', async context => {
  const thread = mockThread(context, '你好哦');
  thread.titleSource = 'automatic';
  await runAsyncWorker({ agent: 'codex', sessionId: thread.id, mode: 'refine', event: 'stop', status: 'done', turnCount: 1 });
  assert.equal(thread.title, '✅ 问候交流');
});

test('a stale preview cannot overwrite a later manual name', async context => {
  const thread = mockThread(context, '旧标题');
  seedWorker(thread);
  thread.title = 'FPGA';
  const result = await renameSession('codex', thread.id, '✅ 预览标题', { expectedTitle: '旧标题', status: 'done', lock: false });
  assert.ok(result.skipped);
  assert.equal(thread.title, 'FPGA');
});

test('Codex publishes before returning, recovers from first-prompt echo and respects later edits', async context => {
  const adapter = ADAPTERS.codex;
  assert.equal(adapter.CODEX_DIR, path.join(home, '.codex'));
  fs.mkdirSync(adapter.CODEX_DIR, { recursive: true });
  const db = new DatabaseSync(adapter.CODEX_DB_PATH);
  const previous = config.loadConfig();
  context.after(() => { db.close(); config.saveConfig(previous); });
  config.updateConfig({ llm: { enabled: false } });
  db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT, created_at INTEGER,
    updated_at INTEGER, updated_at_ms INTEGER, recency_at INTEGER, rollout_path TEXT, cwd TEXT);
    INSERT INTO threads VALUES ('test','你好哦','你好哦','你好哦',unixepoch(),1,1000,1,'','')`);
  const payload = { session_id: 'test', prompt: '你好哦' };
  const read = () => db.prepare('SELECT * FROM threads WHERE id = ?').get('test');
  const jobs = [];
  const schedule = job => jobs.push(job);
  await handleHookEvent('codex', 'UserPromptSubmit', payload, schedule);
  assert.equal(read().name, '⏳ 你好哦');
  assert.equal(jobs[0].checkFirstTitle, true);
  assert.ok(read().updated_at > 1);
  assert.equal(read().recency_at, 1);
  const started = config.getSessionRecord('codex', 'test');
  const worker = { agent: 'codex', sessionId: 'test', event: 'start', mode: 'apply-only', eventId: started.eventId,
    coreTitle: '用户打招呼开场', status: 'running' };
  await runAsyncWorker(worker);
  assert.equal(read().name, '⏳ 用户打招呼开场');
  db.prepare('UPDATE threads SET name=?').run('你好哦');
  await handleHookEvent('codex', 'Stop', { session_id: 'test', last_assistant_message: '想做点什么？' }, schedule);
  assert.equal(jobs[1].checkFirstTitle, true);
  assert.equal(read().name, '⏸️ 用户打招呼开场');
  await runAsyncWorker(worker);
  assert.equal(read().name, '⏸️ 用户打招呼开场');
  db.prepare('UPDATE threads SET name=?').run('Project Atlas');
  const index = fs.readFileSync(adapter.CODEX_INDEX_PATH, 'utf8');
  const rejected = await adapter.writeTitle('test', '旧结果', { expectedTitle: '⏸️ 用户打招呼开场' });
  assert.equal(rejected.titleChanged, true);
  assert.equal(fs.readFileSync(adapter.CODEX_INDEX_PATH, 'utf8'), index);
  await handleHookEvent('codex', 'Interrupt', payload, schedule);
  assert.equal(read().name, '⏹️ Project Atlas');
  assert.equal(config.getSessionRecord('codex', 'test').status, 'error');
  assert.equal(config.getSessionRecord('codex', 'test').statusDetail, 'interrupted');
  assert.equal(read().title, '你好哦');
  assert.equal(config.getSessionRecord('codex', 'test').locked, true);
  fs.appendFileSync(adapter.CODEX_INDEX_PATH, JSON.stringify({ id: 'test', thread_name: 'My new name' }) + '\n');
  const conflict = await adapter.writeTitle('test', '✅ Project Atlas', { expectedTitle: read().name });
  assert.equal(conflict.titleChanged, true);
  assert.equal(read().name, '⏹️ Project Atlas');
  assert.equal(JSON.parse(fs.readFileSync(adapter.CODEX_INDEX_PATH, 'utf8').trim().split('\n').at(-1)).thread_name, 'My new name');
});

test('opt-in Desktop sync binds titles to this turn and refuses stale or edited names', async context => {
  const previous = config.loadConfig();
  context.after(() => config.saveConfig(previous));
  config.updateConfig({ llm: { enabled: false } });
  const sessionId = 'deadcafe-1122-4334-8888-001122334455';
  const transcriptPath = path.join(home, 'desktop.jsonl');
  const prompt = '测试桌面标题';
  const payload = { session_id: sessionId, transcript_path: transcriptPath, prompt };
  const invoke = (event = 'UserPromptSubmit') => handleHookEvent('codex', event, payload, () => {});
  fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'session_meta', payload: { id: sessionId, originator: 'Codex Desktop' } }));
  assert.deepEqual(await invoke(), {});
  assert.equal(await getDesktopSync(sessionId), undefined);
  config.updateConfig({ agents: { codex: { desktopSync: true } } });
  const { hookSpecificOutput } = await invoke();
  assert.equal(hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.ok(!hookSpecificOutput.additionalContext.includes(prompt));
  const sync = await getDesktopSync(sessionId);
  assert.ok(hookSpecificOutput.additionalContext.includes(sync.eventId));
  assert.equal(sync.running, `⏳ ${prompt}`);
  assert.equal(sync.done, `✅ ${prompt}`);
  const adapter = ADAPTERS.codex;
  await invoke('PermissionRequest');
  assert.equal((await getDesktopSync(sessionId)).eventId, sync.eventId);
  assert.equal(adapter.readTitle(sessionId).rawTitle, sync.permission);
  await adapter.writeTitle(sessionId, sync.done);
  assert.deepEqual(await invoke('Stop'), {});
  assert.equal(adapter.readTitle(sessionId).rawTitle, sync.done);
  assert.equal(config.getSessionRecord('codex', sessionId).locked, false);
  const finished = await getDesktopSync(sessionId);
  assert.equal(finished.eventId, sync.eventId);
  assert.equal(finished.done, adapter.readTitle(sessionId).rawTitle);
  await invoke();
  assert.notEqual((await getDesktopSync(sessionId)).eventId, sync.eventId);
  await adapter.writeTitle(sessionId, '💬 手工名称！');
  assert.equal(await getDesktopSync(sessionId), undefined);
  await invoke('Stop');
  assert.equal(adapter.readTitle(sessionId).rawTitle, '✅ 💬 手工名称！');
  assert.equal(config.getSessionRecord('codex', sessionId).locked, true);
  assert.equal((await getDesktopSync(sessionId)).done, adapter.readTitle(sessionId).rawTitle);
});

async function aliasPreview(context, projectAliases) {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', projectAliases, llm: { maxTitleChars: 18 } });
  const thread = await legacyThread(context);
  thread.cwd = 'F:/Work';
  ADAPTERS.codex.readContext = async () => ({ rawTitle: thread.title, cwd: thread.cwd, userMessages: ['优化 Atlas 重试'] });
  const content = JSON.stringify({ keyword: 'Atlas', state: 'done', keepTitle: false,
    summaries: { short: '重试', standard: '优化重试', detailed: '优化超时重试' } });
  globalThis.fetch.mock.mockImplementation(async () => Response.json({ choices: [{ message: { content } }] }));
  const { items } = await backfillSessions({ agent: 'codex', outdatedOnly: true });
  return { thread, items };
}

test('alias changes preserve search, outdated scans and the original title across style changes', async context => {
  const { thread, items } = await aliasPreview(context, [{ project: 'Atlas', alias: '阿特拉斯' }]);
  assert.equal((await applyBackfillPreview(items)).succeeded, 1);
  assert.equal(thread.title, '✅ 阿特拉斯 • 优化重试');
  config.updateConfig({ projectAliases: [{ project: 'Atlas', alias: '地图' }], llm: { customInstruction: '保留版本号' } });
  assert.equal((await scanOutdatedTitles({ agent: 'codex' })).total, 1);
  assert.equal((await listAllSessions({ agent: 'codex', query: '地图' })).length, 1);
  await restyleSessions({ agent: 'codex', apply: true });
  assert.equal(thread.title, '✅ 地图 • 优化重试');
  config.updateConfig({ projectAliases: [], titleStyle: 'action' });
  await restyleSessions({ agent: 'codex', apply: true });
    assert.equal(thread.title, '✅ Atlas • 优化重试');
  assert.equal(globalThis.fetch.mock.callCount(), 1);
});

test('a preview using a directory alias cannot follow a session into another project', async context => {
  const { thread, items } = await aliasPreview(context, [{ project: 'F:/Work', alias: '甲项目' }, { project: 'F:/Other', alias: '乙项目' }]);
  assert.equal(items[0].newTitle, '✅ 甲项目 • 优化重试');
  const original = thread.title;
  thread.cwd = 'F:/Other';
  assert.equal((await applyBackfillPreview(items)).skipped, 1);
  assert.equal(thread.title, original);
});

for (const [alias, label, outcome] of [
  ['地图', '地图', 'retain searchable originals after acceptance'],
  ['长'.repeat(24), 'Atlas', 'fall back when aliases exceed the limit'],
]) {
  test(`duplicate suggestions ${outcome}`, async context => {
    const { applyDuplicateSuggestion } = await import('../src/engine.mjs');
    const { thread, items } = await aliasPreview(context, [{ project: 'Atlas', alias }]);
    assert.equal((await applyBackfillPreview(items)).succeeded, 1);
    const sibling = { ...thread, id: 'manual-sibling', title: `${label} ● 优化重试` };
    ADAPTERS.codex.listSessions = async () => [{ ...thread }, sibling];
    const rows = await listAllSessions({ agent: 'codex', duplicates: true });
    const target = rows.find(row => row.id === thread.id);
    assert.equal(target.duplicateSuggestion, `${label} • 优化超时重试`);
    const change = { scope: 'codex', expectedTitle: thread.title, eventId: target.eventId, coreTitle: target.duplicateSuggestion };
    assert.equal((await applyDuplicateSuggestion('codex', thread.id, change)).locked, true);
    assert.equal((await listAllSessions({ agent: 'codex', query: 'Atlas • 优化超时重试' })).length, 1);
    assert.equal(globalThis.fetch.mock.callCount(), 1);
  });
}

function mockAntigravityInitialRace(context, { initialTitle, initialSource, transitionTitle, transitionSource = 'unknown', prompt, transitionAfter = 2 } = {}) {
  const session = {
    id: `agy-race-${context.name}-${Math.random().toString(16).slice(2)}`,
    title: initialTitle,
    titleSource: initialSource,
    createdAt: Date.now(),
    userMessages: [prompt],
  };
  let contextReads = 0;
  const original = ADAPTERS.antigravity;
  context.after(() => { ADAPTERS.antigravity = original; });
  ADAPTERS.antigravity = {
    listSessions: async () => [{ agent: 'antigravity', id: session.id, title: session.title }],
    readTitle: async () => ({
      rawTitle: session.title, titleSource: session.titleSource, createdAt: session.createdAt,
    }),
    readContext: async () => {
      contextReads++;
      if (transitionTitle && contextReads === transitionAfter) {
        session.title = transitionTitle;
        session.titleSource = transitionSource;
      }
      return {
        sessionId: session.id, rawTitle: session.title, titleSource: session.titleSource,
        createdAt: session.createdAt, userMessages: [...session.userMessages],
        assistantMessage: '正在处理', runState: session.runState || 'RUN_STATE_RUNNING', cwd: 'F:/Project', transcriptPath: '',
      };
    },
    writeTitle: async (id, next, hint = {}) => {
      assert.equal(id, session.id);
      if (hint.expectedTitle !== undefined && session.title !== hint.expectedTitle) {
        return { ok: false, titleChanged: true, error: 'Title changed before write' };
      }
      session.title = next;
      session.titleSource = 'unknown';
      return { ok: true };
    },
  };
  context.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    keyword: 'Agent Title Sync',
    summaries: { short: '修复竞态', standard: '修复 Antigravity 标题竞态', detailed: '修复 Antigravity 原生改名竞态并保护手动名称' },
    keepTitle: false, state: 'done',
  }) } }] }));
  return session;
}

async function unavailableSummary(context, { prompt = 'example如何申请开通，都需要什么资料', native = 'Example 申请开通指南', llm = {} } = {}) {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', keywordSeparator: '▪',
    llm: { retitleOnTurns: [1, 3], ...llm } });
  const session = mockAntigravityInitialRace(context, {
    initialTitle: prompt, initialSource: 'automatic', transitionTitle: native, prompt, transitionAfter: 1,
  });
  const fetchModel = globalThis.fetch;
  fetchModel.mock.mockImplementation(async () => new Response(null, { status: 401 }));
  const record = () => config.getSessionRecord('antigravity', session.id);
  async function hook(event, input) {
    const jobs = [];
    await handleHookEvent('antigravity', event, {
      conversationId: session.id, invocationNum: 0, prompt: input,
      lastAssistantMessage: event === 'Stop' ? '如果校验失败，请检查资料。' : '',
    }, job => jobs.push(job));
    for (const job of jobs) await runAsyncWorker(job);
  }
  await hook('PreInvocation', prompt);
  return { session, record, hook, fetchModel };
}

test('a failed Antigravity title is repaired by a background retry without another successful hook', async context => {
  const { session, record, hook, fetchModel } = await unavailableSummary(context, {
    llm: { model: 'main', fallbackModel: 'backup' },
  });
  await hook('Stop');
  assert.equal(record().pendingTitleRetry.attempts, 0);
  session.runState = 'RUN_STATE_IDLE';
  const now = Date.now() + 2 * 60 * 1000;
  context.mock.method(Date, 'now', () => now);
  fetchModel.mock.mockImplementation(async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    keyword: 'Example', summaries: { standard: '核对开户材料' }, state: 'done', keepTitle: false,
  }) } }] }));
  const calls = fetchModel.mock.callCount();
  const retryPendingTitle = (await import('../src/engine.mjs')).retryPendingTitle;
  const result = await retryPendingTitle({ background: true });
  assert.equal(result.ok, true);
  assert.equal(fetchModel.mock.callCount(), calls + 1);
  assert.equal(session.title, '✅ Example ▪ 核对开户材料');
  assert.equal(record().pendingTitleRetry, undefined);
});

test('a failed background title retry keeps its attempt budget across the next conversation turn', async context => {
  const { session, record, hook, fetchModel } = await unavailableSummary(context, {
    llm: { model: 'main', fallbackModel: 'backup' },
  });
  await hook('Stop');
  session.runState = 'RUN_STATE_IDLE';
  let now = Date.now() + 2 * 60 * 1000;
  context.mock.method(Date, 'now', () => now);
  fetchModel.mock.mockImplementation(async () => {
    now += 2000;
    return new Response(null, { status: 503 });
  });
  const retryPendingTitle = (await import('../src/engine.mjs')).retryPendingTitle;
  await retryPendingTitle({ background: true });
  const firstRetry = record().pendingTitleRetry;
  assert.equal(firstRetry.attempts, 1);
  assert.equal(firstRetry.after, now + 5 * 60000);

  await hook('PreInvocation', '继续');
  await hook('Stop');
  assert.equal(record().pendingTitleRetry.attempts, firstRetry.attempts);
  assert.equal(record().pendingTitleRetry.after, firstRetry.after);
  assert.equal(record().pendingTitleRetry.failedAt, firstRetry.failedAt);

  const beforeCooldown = fetchModel.mock.callCount();
  now = firstRetry.after - 1;
  await retryPendingTitle({ background: true });
  assert.equal(fetchModel.mock.callCount(), beforeCooldown);
  now = firstRetry.after;
  const beforeSecondRetry = fetchModel.mock.callCount();
  await retryPendingTitle({ background: true });
  const secondRetry = record().pendingTitleRetry;
  assert.equal(fetchModel.mock.callCount(), beforeSecondRetry + 2);
  assert.equal(secondRetry.attempts, 2);

  now = secondRetry.after;
  const beforeThirdRetry = fetchModel.mock.callCount();
  await retryPendingTitle({ background: true });
  const finalRetry = record().pendingTitleRetry;
  assert.equal(fetchModel.mock.callCount(), beforeThirdRetry + 2);
  assert.equal(finalRetry.attempts, 3);

  now = finalRetry.after;
  const afterFinalRetry = fetchModel.mock.callCount();
  await retryPendingTitle({ background: true });
  assert.equal(fetchModel.mock.callCount(), afterFinalRetry);
  assert.equal(record().pendingTitleRetry.attempts, 3);
});

test('Antigravity formats the verified native title on HTTP 401 and recovers beyond the last scheduled turn', async context => {
  const { session, record, hook, fetchModel } = await unavailableSummary(context);
  assert.equal(session.title, '⏳ Example ▪ 申请开通指南');
  assert.equal(record().lastHookModelError, 'HTTP 401');
  assert.equal(record().llmTitledTurn, 0);
  assert.equal(record().locked, false);
  assert.equal((await listAllSessions({ agent: 'antigravity' }))[0].needsRetitle, true);
  await hook('Stop');
  assert.equal(fetchModel.mock.callCount(), 1);
  assert.equal(session.title, '✅ Example ▪ 申请开通指南');
  config.upsertSessionRecord('antigravity', session.id, { turnCount: 3 });
  fetchModel.mock.mockImplementation(async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    keyword: 'Example', summaries: { standard: '核对开户材料' }, state: 'done', keepTitle: true,
  }) } }] }));
  await hook('PreInvocation', '继续');
  await hook('Stop');
  assert.equal(session.title, '✅ Example ▪ 核对开户材料');
  assert.equal(record().llmTitledTurn, 4);
  assert.equal(record().lastHookModelError, '');
  assert.equal(fetchModel.mock.callCount(), 2);
});

test('Antigravity keeps an unsplittable native title during an outage and respects a later manual rename', async context => {
  const { session, record, hook, fetchModel } = await unavailableSummary(context, {
    prompt: '请帮我看看应该如何申请开通，都需要什么资料', native: '申请开通指南',
  });
  assert.equal(session.title, '⏳ 申请开通指南');
  await hook('Stop');
  session.title = '我的私人笔记';
  await hook('PreInvocation', '继续');
  assert.equal(session.title, '⏳ 我的私人笔记');
  assert.equal(record().locked, true);
  assert.equal(fetchModel.mock.callCount(), 1);
});

test('a hook with no native title keeps a marked temporary summary when both models fail', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', keywordSeparator: '│', llm: { model: 'main', fallbackModel: 'backup' } });
  const prompt = '帮我排查图片加载超时的原因';
  const thread = mockCodexAdapter(context, '⏳ 排查图片加载超时的原因');
  ADAPTERS.codex.readContext = async () => ({ rawTitle: thread.title, userMessages: [prompt], assistantMessage: '完成' });
  const models = [];
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    models.push(JSON.parse(options.body).model);
    throw new Error('offline');
  });
  const coreTitle = '排查图片加载超时的原因';
  const record = config.upsertSessionRecord('codex', thread.id, {
    coreTitle, lastWrittenTitle: thread.title, lastWrittenCore: coreTitle, eventId: 'both-offline', turnCount: 1,
  });
  await runAsyncWorker({ ...record, mode: 'refine', event: 'stop', status: 'done' });
  assert.deepEqual(models, ['main', 'backup']);
  assert.equal(thread.title, '✅ 待摘要 │ 排查图片加载超时的原因');
  const saved = config.getSessionRecord('codex', thread.id);
  assert.equal(saved.llmTitledTurn, 0);
  assert.equal(saved.titles, undefined);
  assert.match(saved.lastHookModelError, /主模型 offline，备选模型 offline/);
});

for (const edited of [false, true]) {
  test('a later successful summary revisits a failed idle title once, external edit ' + edited, async context => {
    const { session, record, hook } = await unavailableSummary(context);
    await hook('Stop');
    session.runState = 'RUN_STATE_IDLE';
    if (edited) session.title = '长期笔记';
    const thread = mockCodexAdapter(context, '⏳ 旧标题');
    globalThis.fetch.mock.resetCalls();
    globalThis.fetch.mock.mockImplementation(async () => Response.json({ choices: [{ message: { content: JSON.stringify({
      keyword: 'Example', summaries: { standard: '核对开户材料' }, state: 'waiting', keepTitle: false,
    }) } }] }));
    const job = seedWorker(thread);
    config.upsertSessionRecord('codex', thread.id, { turnCount: 1, eventId: 'online' });
    await runAsyncWorker({ ...job, eventId: 'online' });
    assert.equal(session.title, edited ? '长期笔记' : '✅ Example ▪ 核对开户材料');
    assert.equal(record().status, 'done');
    assert.equal(record().llmTitledTurn, edited ? 0 : 1);
    assert.equal(record().manualAt, undefined);
    assert.equal(record().pendingTitleRetry, undefined);
    assert.equal(globalThis.fetch.mock.callCount(), edited ? 1 : 2);
  });
}

test('Antigravity rechecks active and archived conversations at the automatic write', async context => {
  config.saveAgyEndpoint('127.0.0.1:12345', 'mock');
  const conversation = { id: context.name, annotations: { title: '现有标题' }, state: { runState: 'RUN_STATE_RUNNING' } };
  const read = context.mock.method(globalThis, 'fetch', async () => Response.json({ conversation }));
  const retry = { automaticRetry: true, expectedTitle: conversation.annotations.title };
  const write = () => ADAPTERS.antigravity.writeTitle(conversation.id, '补算标题', retry);
  assert.equal((await write()).ok, false);
  conversation.state.runState = 'RUN_STATE_IDLE';
  conversation.annotations.archived = true;
  assert.equal((await write()).ok, false);
  assert.equal(read.mock.callCount(), 2);
});

test('a second outage keeps the idle title eligible after a cooldown without duplicating requests', async context => {
  const { session, record, hook } = await unavailableSummary(context);
  await hook('Stop');
  session.runState = 'RUN_STATE_IDLE';
  const previousEvent = record().eventId;
  const thread = mockCodexAdapter(context, '⏳ 旧标题');
  let attempts = 0;
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  globalThis.fetch.mock.mockImplementation(async (url, request) => {
    if (request.body.includes('example如何申请') && ++attempts === 1) return new Response(null, { status: 503 });
    const content = JSON.stringify({ keyword: 'Example', summaries: { standard: '核对开户材料' }, state: 'done' });
    return Response.json({ choices: [{ message: { content } }] });
  });
  async function successfulHook(eventId) {
    const job = seedWorker(thread);
    thread.title = '⏳ 旧标题';
    config.upsertSessionRecord('codex', thread.id, { turnCount: 1, llmTitledTurn: 0, titles: undefined, eventId });
    await runAsyncWorker({ ...job, eventId });
  }
  await successfulHook('online');
  assert.equal(record().eventId, previousEvent);
  assert.equal(record().lastHookModelError, 'HTTP 503');
  assert.equal(session.title, '✅ Example ▪ 申请开通指南');
  await successfulHook('too-soon');
  assert.equal(attempts, 1);
  now += 6 * 60 * 1000;
  await successfulHook('recovered');
  assert.equal(attempts, 2);
  assert.equal(session.title, '✅ Example ▪ 核对开户材料');
  assert.equal(record().lastHookModelError, '');
  assert.equal(record().pendingTitleRetry, undefined);
});

test('Codex retains a first summary failure across status changes and retries on the next prompt', async context => {
  const thread = mockThread(context, '⏳ 旧标题');
  seedWorker(thread);
  config.upsertSessionRecord('codex', thread.id, { turnCount: 4, lastHookModelError: 'HTTP 401' });
  const jobs = [];
  await handleHookEvent('codex', 'PermissionRequest', { session_id: thread.id }, job => jobs.push(job));
  assert.equal(config.getSessionRecord('codex', thread.id).lastHookModelError, 'HTTP 401');
  await handleHookEvent('codex', 'UserPromptSubmit', { session_id: thread.id, prompt: '继续处理' }, job => jobs.push(job));
  for (const job of jobs) await runAsyncWorker(job);
  assert.equal(thread.title, '⏳ 问候交流');
  assert.equal(config.getSessionRecord('codex', thread.id).lastHookModelError, '');
  assert.equal(globalThis.fetch.mock.callCount(), 1);
});

test('Antigravity normalizes a string invocation number and wrapped last_user_input', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', keywordSeparator: '•' });
  const prompt = '排查无提示字段的标题同步';
  const session = mockAntigravityInitialRace(context, {
    initialTitle: 'Antigravity 自动标题', initialSource: 'unknown', prompt, transitionAfter: Number.MAX_SAFE_INTEGER,
  });
  const jobs = [];
  await handleHookEvent('antigravity', 'PreInvocation', {
    conversationId: session.id, invocationNum: '0', last_user_input: `<USER_REQUEST>${prompt}</USER_REQUEST>`,
  }, job => jobs.push(job));
  assert.equal(jobs.length, 1);
  await runAsyncWorker(jobs[0]);
  assert.equal(session.title, '⏳ Agent Title Sync • 修复 Antigravity 标题竞态');
  const record = config.getSessionRecord('antigravity', session.id);
  assert.equal(record.locked, false);
  assert.equal(record.llmTitledTurn, 1);
  assert.equal(typeof record.titleRule, 'string');
  assert.notEqual(record.titleRule, '');
});

test('Antigravity accepts its native first-turn title transition before writing the configured title', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', keywordSeparator: '•' });
  const prompt = '验证原生标题与规则标题的竞态';
  const session = mockAntigravityInitialRace(context, {
    initialTitle: prompt, initialSource: 'automatic', transitionTitle: '原生标题竞态验证', prompt, transitionAfter: 1,
  });
  const jobs = [];
  await handleHookEvent('antigravity', 'PreInvocation', { conversationId: session.id, invocationNum: 0, prompt }, job => jobs.push(job));
  await runAsyncWorker(jobs[0]);
  assert.equal(session.title, '⏳ Agent Title Sync • 修复 Antigravity 标题竞态');
  const record = config.getSessionRecord('antigravity', session.id);
  assert.equal(record.locked, false);
  assert.equal(record.llmTitledTurn, 1);
});

test('Antigravity preserves a manual first-turn rename instead of treating it as native', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  config.updateConfig({ titleStyle: 'keywords', protectionMode: 'strict', keywordSeparator: '•' });
  const prompt = '验证手动改名保护';
  const manual = '用户手动设置的名称';
  const session = mockAntigravityInitialRace(context, {
    initialTitle: prompt, initialSource: 'automatic', transitionTitle: manual, prompt, transitionAfter: 1,
  });
  const jobs = [];
  await handleHookEvent('antigravity', 'PreInvocation', { conversationId: session.id, invocationNum: 0, prompt }, job => jobs.push(job));
  await runAsyncWorker(jobs[0]);
  assert.equal(parseTitlePrefix(session.title).coreTitle, manual);
  assert.equal(config.getSessionRecord('antigravity', session.id).locked, true);
});
