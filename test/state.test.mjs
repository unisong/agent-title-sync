import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const tmp = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(tmp, 'ats-state-'));
const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
Object.assign(process.env, { HOME: home, USERPROFILE: home });
after(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  assert.equal(path.dirname(fs.realpathSync(home)), tmp);
  fs.rmSync(home, { recursive: true, force: true });
});

const moduleUrl = new URL('../src/config.mjs', import.meta.url).href;
const config = await import(moduleUrl);
assert.equal(config.DATA_DIR, path.join(home, '.agent-title-sync'));

test('legacy migration preserves over 2000 locks and never reimports stale titles', () => {
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  const sessions = Object.fromEntries(Array.from({ length: 2005 }, (_, index) =>
    [`codex:${index}`, { locked: true, coreTitle: `原名 ${index}`, updatedAt: index }]));
  const legacy = JSON.stringify({ sessions });
  fs.writeFileSync(config.STATE_PATH, legacy);
  assert.deepEqual(config.loadState().sessions, sessions);
  config.upsertSessionRecord('codex', '0', { coreTitle: '新标题' });
  config.saveState(config.loadState());
  const saved = Object.values(config.loadState().sessions);
  assert.equal(saved.filter(record => record.locked).length, 2005);
  assert.equal(config.getSessionRecord('codex', '0').coreTitle, '新标题');
  assert.equal(fs.readFileSync(config.STATE_PATH, 'utf8'), legacy);
  fs.writeFileSync(config.STATE_PATH, JSON.stringify({ sessions: { 'codex:stale': { locked: true } } }));
  assert.equal(config.getSessionRecord('codex', 'stale'), null);
});

test('concurrent processes retain distinct writes and only one claims each event and reconciliation interval', async () => {
  config.upsertSessionRecord('codex', 'shared', { eventId: 'initial', locked: true }, null);
  const script = `
    import assert from 'node:assert/strict';
    import { DATA_DIR, upsertSessionRecord, claimReconciliation } from ${JSON.stringify(moduleUrl)};
    assert.equal(DATA_DIR, ${JSON.stringify(config.DATA_DIR)});
    const id = process.argv[1];
    const won = upsertSessionRecord('codex', 'shared', { eventId: id }, 'initial');
    const claimed = claimReconciliation(10000, 5000);
    for (let index = 0; index < 8; index++) upsertSessionRecord('codex', id + '-' + index, { eventId: id }, null);
    console.log(JSON.stringify({ id, won: Boolean(won), claimed }));
  `;
  const run = promisify(execFile);
  const children = await Promise.allSettled(['one', 'two', 'three', 'four'].map(id => run(process.execPath,
    ['--no-warnings', '--input-type=module', '-e', script, id], { timeout: 12000, windowsHide: true })));
  const results = children.map(child => {
    if (child.status === 'rejected') throw child.reason;
    return JSON.parse(child.value.stdout);
  });
  assert.equal(results.filter(result => result.won).length, 1);
  assert.equal(results.filter(result => result.claimed).length, 1);
  assert.equal(config.claimReconciliation(14999, 5000), false);
  assert.equal(config.claimReconciliation(15000, 5000), true);
  assert.equal(config.upsertSessionRecord('codex', 'shared', { locked: false }, 'initial'), null);
  const { sessions } = config.loadState();
  assert.equal(sessions['codex:shared'].locked, true);
  assert.equal(sessions['codex:shared'].eventId, results.find(result => result.won).id);
  for (const { id } of results) {
    for (let index = 0; index < 8; index++) assert.equal(sessions[`codex:${id}-${index}`].eventId, id);
  }
});

test('history records only confirmed text and lock changes within the session and variant', () => {
  const variant = 'codebuddy';
  const read = options => config.listTitleHistory('workbuddy', 'history', { variant, ...options });
  const write = (patch, source, beforeCore, expected = 'one') => config.upsertSessionRecord('workbuddy', 'history', patch, expected, {
    history: { source, variant, beforeCore, beforeSource: 'external' },
  });
  config.upsertSessionRecord('workbuddy', 'history', { coreTitle: '起点', eventId: 'one' });
  assert.equal(write({ coreTitle: '过期' }, 'model', '起点', 'stale'), null);
  assert.deepEqual(read(), []);
  write({ coreTitle: '整理项目' }, 'model', '起点');
  write({ lastWrittenTitle: '✅ 整理项目' }, 'status', '整理项目');
  write({ locked: true, fullyLocked: true }, 'lock', '整理项目');
  write({ locked: true, fullyLocked: true }, 'lock', '整理项目');
  write({ coreTitle: '恢复原文', fullyLocked: false }, 'restore', '外部改名');
  const recent = read({ limit: 2 });
  assert.equal(recent.length, 2);
  const all = recent.concat(read({ beforeId: recent[1].id }));
  assert.deepEqual(read({ oldest: true, limit: 1 }), [all.at(-1)]);
  assert.deepEqual(all.map(entry => [entry.source, entry.coreTitle, entry.fullyLocked]), [
    ['restore', '恢复原文', false], ['external', '外部改名', true], ['lock', '整理项目', true],
    ['model', '整理项目', false], ['external', '起点', false],
  ]);
  const id = recent[0].id;
  assert.deepEqual(config.getTitleHistoryEntry('workbuddy', 'history', id, { variant }), recent[0]);
  assert.equal(config.getTitleHistoryEntry('workbuddy', 'history', id), null);
  assert.equal(config.getTitleHistoryEntry('workbuddy', 'other', id, { variant }), null);
  assert.equal(config.getTitleHistoryEntry('claude', 'history', id, { variant }), null);
  const database = new DatabaseSync(config.STATE_DB_PATH);
  try {
    database.exec(`CREATE TRIGGER rollback_test BEFORE INSERT ON title_history
      WHEN NEW.coreTitle = '写入失败' BEGIN SELECT RAISE(ABORT, 'failure'); END`);
    assert.throws(() => write({ coreTitle: '写入失败' }, 'model', '外部变化'), /failure/);
    assert.equal(config.getSessionRecord('workbuddy', 'history').coreTitle, '恢复原文');
    assert.deepEqual(read(), all);
  } finally { database.close(); }
});

test('prompt placeholders are never seeded, recorded or sampled, including status changes and rollback', async () => {
  const dsh = await import('../src/adapters/dsh.mjs');
  const prompt = 'private text '.repeat(8).trim();
  const transcriptPath = path.join(home, 'dsh-placeholder.jsonl');
  fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'user/message', data: { source: { kind: 'user' }, content: prompt } }) + '\n');
  const placeholder = await dsh.readContext('placeholder', { transcriptPath });
  assert.equal(placeholder.rawTitle, prompt.slice(0, 60));
  assert.equal(placeholder.promptFallback, true);
  fs.appendFileSync(transcriptPath, JSON.stringify({ type: 'session/title', data: { source: { kind: 'user' }, title: '用户自定' } }));
  assert.equal((await dsh.readContext('placeholder', { transcriptPath })).promptFallback, false);

  const samples = config.getPreferenceStats();
  const write = (coreTitle, promptFallback, history) => config.upsertSessionRecord('codex', 'placeholder', {
    coreTitle, lastWrittenCore: coreTitle, promptFallback,
  }, undefined, { history });
  const names = () => config.listTitleHistory('codex', 'placeholder').map(entry => entry.coreTitle);
  const hidden = { beforeCore: '', beforePrompt: true, promptCore: prompt };
  write(prompt, false);
  write(prompt, false, { source: 'status', ...hidden });
  assert.deepEqual(names(), []);
  write('用户自定', false, { source: 'manual', ...hidden, learn: true });
  write(prompt, true, { source: 'rollback', beforeCore: '用户自定', afterPrompt: true });
  assert.deepEqual(names(), ['用户自定']);
  write('新的标题', false, { source: 'model', ...hidden });
  assert.deepEqual(names(), ['新的标题', '用户自定']);
  assert.deepEqual(config.getPreferenceStats(), samples);
});

test('preferences sample opted-in manual edits once per session and clear independently of history', () => {
  const edit = (id, beforeCore, coreTitle, learn, source = 'manual') => config.upsertSessionRecord('codex', id, { coreTitle }, undefined,
    { history: { source, beforeCore, learn } });
  const empty = { samples: 0, shorter: 0, longer: 0, keyword: 0, action: 0, question: 0 };
  edit('one', '原名', '新的记录', false);
  edit('two', '原名', '不参与统计', true, 'restore');
  edit('three', '原名', '原名', true);
  assert.deepEqual(config.getPreferenceStats(), empty);
  edit('one', '整理非常长的项目记录', '项目 · 排查', true);
  assert.deepEqual(config.getPreferenceStats(), { ...empty, samples: 1, shorter: 1, keyword: 1 });
  edit('one', '项目 · 排查', '修复数据库高峰期连接错误', true);
  edit('two', '原名', '重试？', true);
  assert.deepEqual(config.getPreferenceStats(), { ...empty, samples: 2, longer: 1, action: 1, question: 1 });
  const history = config.listTitleHistory('codex', 'one');
  assert.equal(config.clearPreferenceStats(), 2);
  assert.deepEqual(config.getPreferenceStats(), empty);
  assert.deepEqual(config.listTitleHistory('codex', 'one'), history);
});

test('aliases validate names, absolute directories and duplicates without changing unrelated settings', () => {
  assert.equal(config.defaultConfig().keywordSeparator, '•');
  const settings = config.saveConfig({ llm: { apiKey: '', enabled: false } });
  assert.equal(settings.learnPreferences, false);
  assert.deepEqual(settings.projectAliases, []);
  const aliases = [{ project: ' Example ', alias: ' 示例 ' }, { project: 'C:\\Demo', alias: '项目' }];
  config.updateConfig({ projectAliases: aliases, learnPreferences: true });
  assert.deepEqual(config.loadConfig().projectAliases[0], { project: 'Example', alias: '示例' });
  assert.equal(config.projectKey('\\\\?\\UNC\\Server\\Share\\Demo\\'), '//server/share/demo');
  assert.equal(config.projectKey('C:\\demo\\..\\'), 'c:/');
  assert.equal(config.projectKey('/Work/Project/'), '/Work/Project');
  for (const project of ['example', 'c:/demo/', './relative', '', 'abc\nxyz']) {
    assert.throws(() => config.updateConfig({ projectAliases: [...aliases, { project, alias: '项目' }] }));
  }
  for (const alias of ['', 2, '项目·标签', '项目‧简称', '项目•简称', '项目●简称', '项目▪简称', '项目›简称', '项目│简称', '项目▸简称', 'a/b', '字'.repeat(33)]) {
    assert.throws(() => config.updateConfig({ projectAliases: [{ project: 'valid', alias }] }));
  }
  assert.throws(() => config.updateConfig({ learnPreferences: 'false' }));
  assert.equal(config.loadConfig().projectAliases.length, 2);
  assert.equal(config.updateConfig({ projectAliases: [] }).learnPreferences, true);
  assert.deepEqual(config.loadConfig().projectAliases, []);
});

test('saved separators survive reload and only the retired arrow changes', context => {
  const previous = config.loadConfig();
  context.after(() => config.saveConfig(previous));
  const old = { ...previous, version: 2, keywordSeparator: '●', agents: {
    ...previous.agents, codex: { ...previous.agents.codex, keywordSeparator: '▸' },
  } };
  config.atomicWriteJson(config.CONFIG_PATH, old);
  const migrated = config.loadConfig();
  assert.equal(migrated.keywordSeparator, '●');
  assert.equal(migrated.agents.codex.keywordSeparator, '›');
  for (const keywordSeparator of ['·', '‧', '•', '●', '▪', '›', '│']) {
    config.updateConfig({ keywordSeparator });
    assert.equal(config.loadConfig().keywordSeparator, keywordSeparator);
  }
  assert.throws(() => config.updateConfig({ keywordSeparator: '▸' }), /keywordSeparator/);
  config.atomicWriteJson(config.CONFIG_PATH, { keywordSeparator: '▸', agents: { codex: { keywordSeparator: 'invalid' } } });
  assert.equal(config.forAgent(config.loadConfig(), 'codex').keywordSeparator, '›');
});
