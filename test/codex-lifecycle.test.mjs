import test, { after } from 'node:test';
import assert from 'node:assert/strict';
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

function transcript(name, entries) {
  const file = path.join(home, name);
  const lines = entries.map(entry => JSON.stringify(entry) + '\n');
  fs.writeFileSync(file, name.endsWith('.zst') ? Buffer.concat(lines.map(line => zlib.zstdCompressSync(Buffer.from(line)))) : lines.join(''));
  return file;
}

test('Codex protects a title-only legacy row and supports index-only lookups', async () => {
  database.exec(`CREATE TABLE threads (id TEXT, title TEXT, updated_at INTEGER, first_user_message TEXT);
    INSERT INTO threads VALUES ('legacy', 'Project Atlas', 123, 'first prompt'), ('echo', 'query', 122, 'query')`);
  const live = codex.readTitle('legacy');
  assert.equal(live.titleSource, 'unknown');
  assert.equal(resolveTitleProtection(null, live).locked, true);
  assert.equal((await codex.readContext('legacy')).rawTitle, 'Project Atlas');
  assert.equal((await codex.listSessions({ id: 'echo', limit: 1 }))[0].titleSource, 'automatic');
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
