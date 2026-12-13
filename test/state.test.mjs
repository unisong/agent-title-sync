import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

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
