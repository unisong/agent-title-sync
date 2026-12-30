import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const tmp = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(tmp, 'ats-reconcile-'));
const originalEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex') });
const config = await import('../src/config.mjs');
const { planReconciliation } = await import('../src/reconcile.mjs');
const codex = await import('../src/adapters/codex.mjs');
assert.equal(config.DATA_DIR, path.join(home, '.agent-title-sync'));
assert.equal(codex.CODEX_DIR, path.join(home, '.codex'));
after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  assert.equal(path.dirname(fs.realpathSync(home)), tmp);
  fs.rmSync(home, { recursive: true, force: true });
});

const now = Date.now() - 10000;
const name = '【Project Atlas】  α?';
const record = {
  status: 'running', lastWrittenCore: name, coreTitle: name, lastWrittenTitle: `⏳ ${name}`,
  eventId: 'hook-1', turnId: 'turn-1', locked: true, lastHookAt: now - 1000,
};
const event = {
  sessionId: 'example', transcriptPath: path.join(home, 'sample.jsonl'), rawTitle: record.lastWrittenTitle,
  titleSource: 'unknown', event: 'stop', at: now, turnId: 'turn-1', assistantMessage: '已完成',
};
beforeEach(() => {
  const settings = config.defaultConfig();
  settings.llm.apiKey = '';
  config.saveConfig(settings);
  config.saveState({ sessions: { 'codex:example': record } });
});

test('reconciliation previews the latest explicit transition, retaining the locked text and applied style', async () => {
  config.updateConfig({ agents: { codex: { prefixStyle: 'bracket', prefixPosition: 'suffix' } } });
  const state = config.loadState();
  const items = await planReconciliation({ events: [event, { ...event, event: 'error', at: now - 10 }] });
  assert.deepEqual(items, [{
    agent: 'codex', sessionId: event.sessionId, transcriptPath: event.transcriptPath, oldTitle: event.rawTitle,
    expectedTitle: event.rawTitle, newTitle: `${name} [已完成]`, coreTitle: name, locked: true,
    lifecycleAt: now, turnId: event.turnId, eventId: record.eventId, status: 'done', statusDetail: 'done',
    ok: true, styleOnly: true, source: 'reconcile',
  }]);
  assert.deepEqual(config.loadState(), state);
});

test('reconciliation never infers a terminal state from age or stale data', async () => {
  for (const patch of [{ internal: true }, { offline: true }, { rawTitle: 'my new name' }, { assistantMessage: '' },
    { event: 'other' }, { at: now - 1000 }, { at: now - 86400001 }, { sessionId: 'unknown' }]) {
    assert.deepEqual(await planReconciliation({ events: [{ ...event, ...patch }] }), []);
  }
  for (const patch of [{ fullyLocked: true }, { lastReconciledAt: now }, { manualAt: now + 1 },
    { lastWrittenCore: '' }, { statusDetail: 'permission', status: 'waiting' }]) {
    config.saveState({ sessions: { 'codex:example': { ...record, ...patch } } });
    assert.deepEqual(await planReconciliation({ events: [event] }), []);
  }
  assert.equal((await planReconciliation({ events: [{ ...event, turnId: 'turn-2' }] })).length, 1);
});

test('a missed stop can reconcile an earlier running title only for the same desktop turn', async () => {
  config.upsertSessionRecord('codex', event.sessionId, {
    desktopTurn: 'original', desktopRunningTitles: [event.rawTitle], lastWrittenTitle: `🔍 排查中 ${name}`,
  });
  const [preview] = await planReconciliation({ events: [event], auto: true });
  assert.equal(preview.expectedTitle, event.rawTitle);
  assert.equal(preview.newTitle, `✅ ${name}`);
  for (const patch of [{ rawTitle: '⏳ 已手动改名' }, { turnId: 'other' }, { titleSource: 'manual' }]) {
    assert.deepEqual(await planReconciliation({ events: [{ ...event, ...patch }], auto: true }), []);
  }
});

test('optional background reconciliation respects agent and global controls', async () => {
  config.updateConfig({ agents: { codex: { reconcile: false } } });
  assert.deepEqual(await planReconciliation({ events: [event], auto: true }), []);
  assert.equal((await planReconciliation({ events: [event] })).length, 1);
  for (const patch of [{ agents: { codex: { protectionMode: 'manual' } } }, { enabled: false },
    { agents: { codex: { enabled: false } } }, { agents: { codex: { statusPrefix: false } } }, { prefixStyle: 'off' }]) {
    config.saveConfig(patch);
    assert.deepEqual(await planReconciliation({ events: [event] }), []);
  }
});

test('automatic repair defers recent hook events, rejects repeated starts and leaves style-only changes alone', async () => {
  const recent = { ...event, at: Date.now() };
  assert.deepEqual(await planReconciliation({ events: [recent], auto: true }), []);
  assert.equal((await planReconciliation({ events: [recent] })).length, 1);
  config.updateConfig({ agents: { codex: { prefixStyle: 'bracket' } } });
  const start = { ...event, event: 'start' };
  assert.deepEqual(await planReconciliation({ events: [start] }), []);
  const next = { ...start, turnId: 'turn-2' };
  assert.deepEqual(await planReconciliation({ events: [next], auto: true }), []);
  assert.equal((await planReconciliation({ events: [next] }))[0].newTitle, `[进行中] ${name}`);
  config.saveState({ sessions: { 'codex:example': { ...record, statusDetail: 'review', status: 'waiting' } } });
  assert.deepEqual(await planReconciliation({ events: [{ ...event, assistantMessage: '请验收' }], auto: true }), []);
  assert.equal((await planReconciliation({ events: [{ ...event, assistantMessage: '请授权' }], auto: true }))[0].statusDetail, 'permission');
});

test('a missed start, interruption and review get distinct status details', async () => {
  const oldTitle = `✅ ${name}`;
  config.saveState({ sessions: { 'codex:example': { ...record, lastWrittenTitle: oldTitle, status: 'done' } } });
  for (const [kind, status, detail] of [['start', 'running', 'running'], ['error', 'error', 'interrupted'], ['stop', 'waiting', 'review']]) {
    const [preview] = await planReconciliation({ events: [{ ...event, turnId: 'turn-2', event: kind, rawTitle: oldTitle, assistantMessage: '请验收' }] });
    assert.equal(preview.status, status);
    assert.equal(preview.statusDetail, detail);
  }
});

test('a new turn needs a confirmed recent start to supersede the currently running hook', async () => {
  config.upsertSessionRecord('codex', event.sessionId, { lastHookEvent: 'start' });
  const later = { ...event, turnId: 'turn-2' };
  for (const startedAt of [undefined, record.lastHookAt, now + 1]) {
    assert.deepEqual(await planReconciliation({ events: [{ ...later, startedAt }], auto: true }), []);
  }
  const repair = async patch => (await planReconciliation({ events: [{ ...later, startedAt: now - 1, ...patch }], auto: true }))[0];
  assert.equal((await repair({ event: 'start', startedAt: now })).turnId, later.turnId);
  assert.equal((await repair({})).status, 'done');
  assert.equal((await repair({ event: 'error', interrupted: false, assistantMessage: '上次用户中断' })).statusDetail, 'error');
  assert.equal((await repair({ event: 'error', interrupted: true })).statusDetail, 'interrupted');
  config.upsertSessionRecord('codex', event.sessionId, { lastHookEvent: 'stop', status: 'done', statusDetail: 'done' });
  const late = { ...later, event: 'error', interrupted: false };
  assert.deepEqual(await planReconciliation({ events: [late], auto: true }), []);
  assert.equal((await repair(late)).statusDetail, 'error');
});

test('the real lifecycle reader produces previews without changing Codex metadata', async () => {
  fs.mkdirSync(codex.CODEX_DIR, { recursive: true });
  const database = new DatabaseSync(codex.CODEX_DB_PATH);
  try {
    database.exec('CREATE TABLE threads (id TEXT, name TEXT, rollout_path TEXT, updated_at_ms INTEGER)');
    database.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(event.sessionId, event.rawTitle, event.transcriptPath, now);
    fs.writeFileSync(event.transcriptPath, JSON.stringify({ timestamp: new Date(now).toISOString(), type: 'event_msg',
      payload: { type: 'task_complete', turn_id: event.turnId, last_agent_message: '已完成' } }));
    const [preview] = await planReconciliation({ auto: true });
    assert.equal(preview.newTitle, `✅ ${name}`);
    assert.equal(database.prepare('SELECT name FROM threads').get().name, event.rawTitle);
    assert.equal(fs.existsSync(codex.CODEX_INDEX_PATH), false);
    const { reconcileCodex, restoreSnapshot } = await import('../src/engine.mjs');
    const applied = await reconcileCodex({ apply: true, sessionIds: [event.sessionId] });
    assert.equal(applied.succeeded, 1);
    assert.equal(codex.readTitle(event.sessionId).rawTitle, preview.newTitle);
    assert.equal(codex.readTitle(event.sessionId).needsSync, false);
    assert.equal((await reconcileCodex()).processed, 0);
    assert.equal((await restoreSnapshot(applied.snapshotPath)).restored, 1);
    assert.equal(codex.readTitle(event.sessionId).rawTitle, event.rawTitle);
    assert.equal(config.getSessionRecord('codex', event.sessionId).locked, true);
    assert.equal((await reconcileCodex()).processed, 0);
  } finally { database.close(); }
});

test('progress, permission and explicit resumption retain the desktop turn until a terminal event', async () => {
  const { getDesktopSync, reconcileCodex, syncRunningProgress } = await import('../src/engine.mjs');
  const sessionId = 'progress';
  const transcriptPath = path.join(home, 'progress.jsonl');
  const database = new DatabaseSync(codex.CODEX_DB_PATH);
  const append = (offset, type, data = {}) => fs.appendFileSync(transcriptPath, JSON.stringify({
    timestamp: new Date(now + offset).toISOString(), type: 'event_msg', payload: { type, turn_id: record.turnId, ...data },
  }) + '\n');
  const repair = async () => (await reconcileCodex({ sessionIds: [sessionId], auto: true, apply: true })).succeeded;
  const title = () => codex.readTitle(sessionId).rawTitle;
  const sync = () => getDesktopSync(sessionId);
  const stage = offset => syncRunningProgress({ now: now + offset });
  try {
    database.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT, name TEXT, rollout_path TEXT, updated_at_ms INTEGER)');
    database.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(sessionId, record.lastWrittenTitle, transcriptPath, now);
    config.updateConfig({ progressMode: 'detailed', agents: { codex: { desktopSync: true } } });
    config.upsertSessionRecord('codex', sessionId, { ...record, transcriptPath, desktopTurn: 'original', lastHookEvent: 'start' });
    append(-1500, 'task_started');
    append(-400, 'plan_updated', { plan: [{ status: 'completed' }, { status: 'pending' }] });
    append(-100, 'exec_command_begin', { call_id: 'test', command: 'npm test' });
    assert.equal(await stage(0), 1);
    assert.equal(title(), `🧪 测试中 1/2 ${name}`);
    assert.equal((await sync()).running, title());
    assert.equal((await sync()).eventId, 'original');
    append(10, 'exec_command_end', { call_id: 'test' });
    append(20, 'patch_apply_begin', { call_id: 'patch' });
    assert.equal(await stage(19999), 0);
    assert.equal(await stage(20000), 1);
    assert.equal(title(), `🔧 修改中 1/2 ${name}`);
    config.updateConfig({ progressMode: 'basic' });
    assert.equal((await sync()).running, title());
    assert.equal(await stage(40000), 1);
    assert.equal(title(), record.lastWrittenTitle);
    append(30, 'apply_patch_approval_request', { call_id: 'patch' });
    assert.equal(await repair(), 1);
    assert.equal(title(), `🔐 ${name}`);
    assert.equal((await sync()).eventId, 'original');
    append(40, 'web_search_end', { call_id: 'other' });
    assert.equal(await repair(), 0);
    assert.equal(title(), `🔐 ${name}`);
    append(50, 'apply_patch_approval_response', { call_id: 'patch', decision: 'approved' });
    assert.equal(await repair(), 1);
    assert.equal((await sync()).eventId, 'original');
    assert.equal(title(), record.lastWrittenTitle);
    append(60, 'task_complete', { last_agent_message: '请验收' });
    assert.equal(await repair(), 1);
    assert.equal(title(), `📋 ${name}`);
    assert.equal(await sync(), undefined);
    assert.equal(config.getSessionRecord('codex', sessionId).locked, true);
  } finally { database.close(); }
});

test('delayed Desktop echoes of basic and detailed progress keep the original text and lock across turns', async () => {
  const { getDesktopSync, handleHookEvent, syncRunningProgress } = await import('../src/engine.mjs');
  fs.mkdirSync(codex.CODEX_DIR, { recursive: true });
  const database = new DatabaseSync(codex.CODEX_DB_PATH);
  const core = '💬 更新  游戏数据！';
  try {
    database.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT, name TEXT, rollout_path TEXT, updated_at_ms INTEGER)');
    for (const locked of [true, false]) {
      const sessionId = locked ? '33332222-1111-4444-8888-111122223333' : '33332222-1111-4444-8888-111122224444';
      const transcriptPath = path.join(home, `${sessionId}.jsonl`);
      fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'session_meta', payload: { id: sessionId, originator: 'Codex Desktop' } }) + '\n');
      database.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(sessionId, core, transcriptPath, now);
      config.upsertSessionRecord('codex', sessionId, { coreTitle: core, lastWrittenCore: core, lastWrittenTitle: core, locked });
      config.updateConfig({ agents: { codex: { desktopSync: true } }, protectionMode: locked ? 'strict' : 'status-only', llm: { enabled: false } });
      for (const detailed of [false, true]) {
        const turnId = detailed ? 'second' : 'first';
        const payload = { session_id: sessionId, turn_id: turnId, transcript_path: transcriptPath, prompt: '继续' };
        const append = (type, data = {}) => fs.appendFileSync(transcriptPath, JSON.stringify({
          timestamp: new Date().toISOString(), type: 'event_msg', payload: { type, turn_id: turnId, ...data },
        }) + '\n');
        config.updateConfig({ progressMode: detailed ? 'detailed' : 'stage', prefixPosition: detailed ? 'suffix' : 'prefix' });
        await handleHookEvent('codex', 'UserPromptSubmit', payload, assert.fail);
        const basic = await getDesktopSync(sessionId);
        assert.equal(basic.running, detailed ? `${core} ⏳` : `⏳ ${core}`);
        assert.deepEqual(config.getSessionRecord('codex', sessionId).desktopRunningTitles, [basic.running]);
        append('task_started');
        append('plan_updated', { plan: [{ status: 'completed' }, { status: 'pending' }] });
        append('exec_command_begin', { call_id: 'inspect', command: 'git status' });
        assert.equal(await syncRunningProgress(), 1);
        const stage = await getDesktopSync(sessionId);
        assert.equal(stage.running, detailed ? `${core} 🔍 排查中 1/2` : `🔍 排查中 ${core}`);
        assert.equal((await codex.writeTitle(sessionId, basic.running)).ok, true);
        assert.equal(await getDesktopSync(sessionId), undefined);
        assert.equal(await syncRunningProgress({ now: Date.now() + 20000 }), 1);
        assert.equal(codex.readTitle(sessionId).rawTitle, stage.running);
        if (detailed) {
          append('exec_command_end', { call_id: 'inspect' });
          append('patch_apply_begin', { call_id: 'edit' });
          assert.equal(await syncRunningProgress({ now: Date.now() + 40000 }), 1);
          assert.equal((await getDesktopSync(sessionId)).running, `${core} 🔧 修改中 1/2`);
        }
        assert.equal((await codex.writeTitle(sessionId, detailed ? stage.running : basic.running)).ok, true);
        await handleHookEvent('codex', 'Stop', { ...payload, last_assistant_message: '已完成' }, assert.fail);
        const saved = config.getSessionRecord('codex', sessionId);
        assert.equal(codex.readTitle(sessionId).rawTitle, detailed ? `${core} ✅` : `✅ ${core}`);
        assert.equal(saved.coreTitle, core);
        assert.equal(saved.lastWrittenCore, core);
        assert.equal(saved.locked, locked);
        assert.equal(config.listTitleHistory('codex', sessionId).some(item => item.source === 'external'), false);
      }
    }
  } finally { database.close(); }
});

test('a confirmed Desktop result survives Stop, deferred classification and reconciliation only in its own turn', async () => {
  const { handleHookEvent, runAsyncWorker } = await import('../src/engine.mjs');
  const { confirmedDesktopStop, readLifecycle } = await import('../src/adapters/codex-rollout.mjs');
  config.updateConfig({ agents: { codex: { desktopSync: true } }, llm: { enabled: false } });
  const sessionId = 'desktop-result';
  const transcriptPath = path.join(home, 'desktop-result.jsonl');
  const desktopTitles = { done: `✅ ${name}`, review: `📋 ${name}`, error: `❌ ${name}`, running: record.lastWrittenTitle };
  const append = (type, data = {}) => fs.appendFileSync(transcriptPath, JSON.stringify({
    timestamp: new Date(now).toISOString(), type: 'event_msg', payload: { type, turn_id: record.turnId, thread_id: sessionId, ...data },
  }) + '\n');
  const written = { threadId: sessionId, title: desktopTitles.review };
  const receipt = { type: 'McpToolCall', server: 'codex_app', tool: 'set_thread_title', status: 'completed',
    arguments: written, result: { isError: false, content: [{ text: JSON.stringify(written) }] } };
  const message = '本次记录了上次构建失败的原因。';
  config.upsertSessionRecord('codex', sessionId, { ...record, desktopTurn: 'original', desktopTitles, transcriptPath, lastHookEvent: 'start' });
  append('task_started');
  append('item_completed', { item: { ...receipt, result: { isError: true } } });
  assert.equal(readLifecycle(transcriptPath).desktopWrite, undefined);
  append('item_completed', { item: { ...receipt, result: { isError: false, content: [{ text: '{"ok":false}' }] } } });
  assert.equal(readLifecycle(transcriptPath).desktopWrite, undefined);
  append('item_completed', { item: receipt });
  append('exec_command_begin', { call_id: 'more-work' });
  assert.equal(readLifecycle(transcriptPath).desktopWrite, undefined);
  append('exec_command_end', { call_id: 'more-work' });
  append('item_completed', { item: receipt });
  append('agent_message', { message });
  assert.equal((await codex.writeTitle(sessionId, desktopTitles.review)).ok, true);
  const lifecycle = { ...readLifecycle(transcriptPath), event: 'stop', sessionId, rawTitle: desktopTitles.review, transcriptPath };
  const preview = patch => planReconciliation({ events: [{ ...lifecycle, ...patch }], auto: true });
  assert.equal((await preview())[0].statusDetail, 'review');
  const completed = { rawTitle: desktopTitles.done, desktopWrite: { sessionId, title: desktopTitles.done } };
  assert.equal((await preview(completed))[0].statusDetail, 'done');
  const finish = { completed: true, terminalType: 'task_complete' };
  assert.equal((await preview({ ...finish, assistantMessage: '' }))[0].statusDetail, 'review');
  assert.equal((await preview({ ...finish, ...completed, assistantMessage: '部署仍失败。' }))[0].statusDetail, 'error');
  assert.equal((await preview({ ...finish, ...completed, assistantMessage: '请授权。' }))[0].statusDetail, 'permission');
  assert.equal((await preview({ ...finish, ...completed, assistantMessage: '上次测试未通过。记录 HTTP 502。' }))[0].statusDetail, 'done');
  const terminal = confirmedDesktopStop({ ...record, desktopTurn: 'original', desktopTitles }, {
    rawTitle: desktopTitles.error, sessionId, turnId: record.turnId, event: 'stop', at: now,
    terminalType: 'task_complete', completed: true,
    desktopWrite: { sessionId, title: desktopTitles.error },
    assistantMessage: '任务已完成；报告 HTTP 502，但已处理并成功重试。',
  });
  assert.equal(terminal.statusDetail, 'done');
  assert.equal((await preview({ ...completed, assistantMessage: '部署仍失败。' }))[0].statusDetail, 'error');
  assert.equal((await preview({ ...completed, assistantMessage: '等待 P2 整阶段验收。' }))[0].statusDetail, 'review');
  for (const interrupted of [true, false]) {
    const [correction] = await preview({ ...completed, event: 'error', interrupted });
    assert.equal(correction.status, 'error');
    assert.equal(correction.statusDetail, interrupted ? 'interrupted' : 'error');
  }
  for (const patch of [{ turnId: 'another' }, { titleSource: 'manual' }, { needsSync: true }, { rawTitle: '手工改名' },
    { desktopWrite: { sessionId: 'other', title: desktopTitles.review } }]) assert.deepEqual(await preview(patch), []);
  const jobs = [];
  const payload = { session_id: sessionId, turn_id: record.turnId, transcript_path: transcriptPath };
  await handleHookEvent('codex', 'Stop', payload, job => jobs.push(job));
  assert.equal(config.getSessionRecord('codex', sessionId).statusDetail, 'review');
  assert.equal(jobs.length, 1);
  await runAsyncWorker(jobs[0]);
  const saved = config.getSessionRecord('codex', sessionId);
  assert.equal(saved.status, 'waiting');
  assert.equal(saved.statusDetail, 'review');
  assert.equal(saved.locked, true);
  assert.equal(codex.readTitle(sessionId).rawTitle, desktopTitles.review);
  assert.deepEqual(await preview({ at: saved.lastHookAt + 1 }), []);
  const newCore = '模型更新后的摘要';
  const newTitle = '📋 ' + newCore;
  const retitled = { ...saved, coreTitle: newCore, lastWrittenCore: newCore, lastWrittenTitle: newTitle, desktopTitles: { review: newTitle } };
  const afterSummary = { ...lifecycle, ...finish, rawTitle: newTitle, assistantMessage: '已完成。' };
  assert.equal(confirmedDesktopStop(retitled, afterSummary).statusDetail, 'review');
  assert.equal(confirmedDesktopStop({ ...retitled, eventId: 'next' }, afterSummary), undefined);
  assert.equal(confirmedDesktopStop(retitled, { ...afterSummary, titleSource: 'manual' }), undefined);
  append('task_started', { turn_id: 'next' });
  assert.equal(readLifecycle(transcriptPath).desktopWrite, undefined);
  await handleHookEvent('codex', 'Interrupt', payload, assert.fail);
  await handleHookEvent('codex', 'Stop', payload, assert.fail);
  assert.equal(config.getSessionRecord('codex', sessionId).statusDetail, 'interrupted');
});

test('Codex Stop respects the same desktop receipt before and after the terminal event', async context => {
  const { handleHookEvent, runAsyncWorker } = await import('../src/engine.mjs');
  const { readLifecycle } = await import('../src/adapters/codex-rollout.mjs');
  config.updateConfig({ agents: { codex: { desktopSync: true } }, llm: { enabled: false } });
  let clock = now;
  context.mock.method(Date, 'now', () => clock);
  const release = '之前累计的 10 次提交一直无法通过在线更新获取。首次下载遇到网络错误，重试后成功。如果仍无法更新，请用 ZIP。';
  const desktopTitles = { done: '✅ ' + name, review: '📋 ' + name, waiting: '⏸️ ' + name, running: record.lastWrittenTitle };
  for (const [receipt, terminal, message, expected, error] of [
    ['done', '', release, 'done'],
    ['done', '', release, 'done', 'HTTP 502'],
    ['done', 'task_complete', release, 'done'],
    ['review', 'turn_complete', '代码和文档均已更新。', 'review'],
    ['waiting', 'turn_completed', '', 'waiting'],
    ['done', 'turn_failed', '上次用户中断。本次已完成。', 'error'],
    ['done', 'turn_aborted', '已完成。', 'interrupted'],
  ]) {
    const sessionId = 'stop-' + (terminal || 'early') + (error ? '-diagnostic' : '');
    const transcriptPath = path.join(home, sessionId + '.jsonl');
    const payload = { session_id: sessionId, turn_id: record.turnId, transcript_path: transcriptPath };
    const append = (type, fields = {}) => fs.appendFileSync(transcriptPath, JSON.stringify({
      timestamp: new Date(now).toISOString(), type: 'event_msg', payload: { type, turn_id: record.turnId, thread_id: sessionId, ...fields },
    }) + '\n');
    const written = { threadId: sessionId, title: desktopTitles[receipt] };
    config.upsertSessionRecord('codex', sessionId, { ...record, transcriptPath, desktopTitles, desktopTurn: 'start', lastHookEvent: 'start' });
    append('task_started');
    append('item_completed', { item: { type: 'McpToolCall', server: 'codex_app', tool: 'set_thread_title', status: 'completed',
      arguments: written, result: { isError: false, content: [{ text: JSON.stringify(written) }] } } });
    if (terminal) append(terminal, { last_agent_message: message });
    assert.ok((await codex.writeTitle(sessionId, written.title)).ok);
    const jobs = [];
    await handleHookEvent('codex', 'Stop', { ...payload, last_assistant_message: message, error }, job => jobs.push(job));
    const saved = () => config.getSessionRecord('codex', sessionId);
    assert.equal(saved().statusDetail, expected, sessionId);
    if (!terminal) append('task_complete', { last_agent_message: message });
    for (const job of jobs) await runAsyncWorker(job);
    assert.equal(saved().statusDetail, expected, sessionId);
    assert.equal(saved().coreTitle, name);
    const entry = { ...readLifecycle(transcriptPath), sessionId, rawTitle: codex.readTitle(sessionId).rawTitle, at: saved().lastHookAt + 111 };
    clock += 6000;
    assert.deepEqual(await planReconciliation({ events: [entry], auto: true }), [], sessionId);
  }
});

test('Codex ignores a different turn’s terminal message and keeps a same-turn failure without desktop sync', async () => {
  const { handleHookEvent } = await import('../src/engine.mjs');
  config.updateConfig({ agents: { codex: { desktopSync: false } }, llm: { enabled: false } });
  for (const [turnId, terminal, lastMessage, expected] of [
    ['previous', 'task_complete', '请验收。', 'done'],
    [record.turnId, 'task_complete', '部署仍失败。', 'error'],
    [record.turnId, 'task_failed', '上次用户中断。', 'error'],
  ]) {
    const sessionId = 'terminal-' + terminal + '-' + turnId;
    const transcriptPath = path.join(home, sessionId + '.jsonl');
    fs.writeFileSync(transcriptPath, JSON.stringify({ timestamp: new Date(now).toISOString(), type: 'event_msg',
      payload: { type: terminal, turn_id: turnId, last_agent_message: lastMessage } }) + '\n');
    config.upsertSessionRecord('codex', sessionId, { ...record, transcriptPath, lastHookEvent: 'start' });
    assert.ok((await codex.writeTitle(sessionId, record.lastWrittenTitle)).ok);
    await handleHookEvent('codex', 'Stop', { session_id: sessionId, turn_id: record.turnId }, () => {});
    assert.equal(config.getSessionRecord('codex', sessionId).statusDetail, expected, sessionId);
  }
});

test('only a plain Stop diagnostic can be corrected by a later completion in the same turn', async context => {
  const { handleHookEvent } = await import('../src/engine.mjs');
  config.updateConfig({ agents: { codex: { desktopSync: false } }, llm: { enabled: false } });
  let clock = now;
  context.mock.method(Date, 'now', () => clock);
  for (const [hook, reason, correctable] of [['Stop', '', true], ['Stop', 'TASK_FAILED', false], ['Interrupt', '', false], ['StopFailure', '', false]]) {
    const sessionId = 'late-' + hook + reason;
    config.upsertSessionRecord('codex', sessionId, { ...record, lastHookEvent: 'start' });
    assert.ok((await codex.writeTitle(sessionId, record.lastWrittenTitle)).ok);
    await handleHookEvent('codex', hook, { session_id: sessionId, turn_id: record.turnId, error: 'HTTP 502',
      stop_reason: reason, last_assistant_message: '本轮执行结束。' }, assert.fail);
    const saved = config.getSessionRecord('codex', sessionId);
    assert.equal(saved.status, 'error');
    const completed = { ...event, sessionId, at: clock + 111, completed: true, terminalType: 'task_complete', rawTitle: saved.lastWrittenTitle };
    clock += 6000;
    const items = await planReconciliation({ events: [completed], auto: true });
    assert.deepEqual(items.map(item => item.statusDetail), correctable ? ['done'] : [], sessionId);
  }
});

test('a fully locked, manually changed, stale or disabled session gets no background stage writes', async () => {
  const { syncRunningProgress } = await import('../src/engine.mjs');
  const sessionId = 'manual';
  const transcriptPath = path.join(home, 'manual.jsonl');
  const database = new DatabaseSync(codex.CODEX_DB_PATH);
  try {
    database.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT, name TEXT, rollout_path TEXT, updated_at_ms INTEGER)');
    database.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(sessionId, record.lastWrittenTitle, transcriptPath, now);
    fs.writeFileSync(transcriptPath, ['task_started', 'patch_apply_begin'].map(type => JSON.stringify({
      timestamp: new Date(now).toISOString(), type: 'event_msg', payload: { type, turn_id: record.turnId },
    })).join('\n'));
    config.updateConfig({ progressMode: 'stage' });
    for (const patch of [{ fullyLocked: true }, { turnId: 'different' }, { manualAt: now + 1 }, { lastHookAt: now + 8000 }]) {
      config.saveState({ sessions: { 'codex:manual': { ...record, transcriptPath, ...patch } } });
      assert.equal(await syncRunningProgress(), 0);
    }
    config.saveState({ sessions: { 'codex:manual': { ...record, transcriptPath } } });
    config.updateConfig({ agents: { codex: { reconcile: false } } });
    assert.equal(await syncRunningProgress(), 0);
    config.updateConfig({ agents: { codex: { reconcile: true } } });
    database.prepare('UPDATE threads SET name = ? WHERE id = ?').run('我自己的名字', sessionId);
    assert.equal(await syncRunningProgress(), 0);
    assert.equal(codex.readTitle(sessionId).rawTitle, '我自己的名字');
  } finally { database.close(); }
});
