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
const { handleHookEvent, runAsyncWorker, renameSession, lockSession, regenerateSingleSession, backfillSessions, getDesktopSync } = await import('../src/engine.mjs');
const { parseTitlePrefix } = await import('../src/title-utils.mjs');
config.saveConfig({ llm: { enabled: true, baseUrl: 'https://mock.invalid', apiKey: '' } });

function mockThread(context, title, duringGeneration = () => {}) {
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
  assert.equal(thread.title, '✅ 问候交流');
});

test('an external rename during model generation wins over the pending response', async context => {
  const thread = mockThread(context, '⏳ 旧标题', live => { live.title = 'Atlas!'; });
  await runAsyncWorker(seedWorker(thread));
  assert.equal(parseTitlePrefix(thread.title).coreTitle, 'Atlas!');
});

test('historical backfill preserves names of unknown origin', async context => {
  const thread = mockThread(context, 'Atlas');
  await backfillSessions({ agent: 'codex', dryRun: false, onlyNeedsFix: false });
  assert.equal(parseTitlePrefix(thread.title).coreTitle, 'Atlas');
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
  assert.equal(read().name, '❌ Project Atlas');
  assert.equal(read().title, '你好哦');
  assert.equal(config.getSessionRecord('codex', 'test').locked, true);
  fs.appendFileSync(adapter.CODEX_INDEX_PATH, JSON.stringify({ id: 'test', thread_name: 'My new name' }) + '\n');
  const conflict = await adapter.writeTitle('test', '✅ Project Atlas', { expectedTitle: read().name });
  assert.equal(conflict.titleChanged, true);
  assert.equal(read().name, '❌ Project Atlas');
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
  await adapter.writeTitle(sessionId, sync.done);
  assert.deepEqual(await invoke('Stop'), {});
  assert.equal(adapter.readTitle(sessionId).rawTitle, sync.done);
  assert.equal(config.getSessionRecord('codex', sessionId).locked, false);
  assert.equal(await getDesktopSync(sessionId), undefined);
  await invoke();
  assert.notEqual((await getDesktopSync(sessionId)).eventId, sync.eventId);
  await adapter.writeTitle(sessionId, '💬 手工名称！');
  assert.equal(await getDesktopSync(sessionId), undefined);
  await invoke('Stop');
  assert.equal(adapter.readTitle(sessionId).rawTitle, '✅ 💬 手工名称！');
  assert.equal(config.getSessionRecord('codex', sessionId).locked, true);
});
