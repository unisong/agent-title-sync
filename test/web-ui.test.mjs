import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

const temporary = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(temporary, 'ats-web-'));
const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex') });
const config = await import('../src/config.mjs');
assert.equal(path.dirname(config.DATA_DIR), home);
assert.equal(config.defaultConfig().ui.idleShutdownMinutes, 45);
config.saveConfig({ ui: { idleShutdownMinutes: 0 }, agents: { codex: { reconcile: false } } });
const { ADAPTERS } = await import('../src/adapters/index.mjs');
const { findRunningUi, startWebUi } = await import('../src/web-ui.mjs');
const { previewStyle } = await import('../src/web-settings.mjs');
const { checkRelease } = await import('../src/version.mjs');
const { url, server } = await startWebUi({ port: '0', openBrowser: false, idleCheckIntervalMs: 10 });

test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  assert.equal(path.dirname(fs.realpathSync(home)), temporary);
  fs.rmSync(home, { recursive: true, force: true });
});

async function api(route, body, expected = 200) {
  const options = body ? { method: 'POST', body: JSON.stringify(body) } : {};
  const response = await fetch(url + '/api/' + route, { ...options, signal: AbortSignal.timeout(5000) });
  const result = await response.json();
  assert.equal(response.status, expected, result.error);
  return result;
}

test('local version checks stay offline and only an explicit console POST checks GitHub', async context => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const originalFetch = globalThis.fetch;
  const releases = [];
  let reply = () => Response.json({ tag_name: 'v' + manifest.version });
  context.mock.method(globalThis, 'fetch', async (request, options) => {
    if (String(request).startsWith(url + '/')) return originalFetch(request, options);
    releases.push(String(request));
    return reply();
  });

  const { running, disk, commit } = await api('version');
  assert.equal(running.version, manifest.version);
  assert.match(running.fingerprint, /^[a-f0-9]{10}$/);
  assert.deepEqual(disk, running);
  if (commit !== null) assert.match(commit, /^[a-f0-9]{7,40}$/);
  const html = await (await fetch(url + '/', { signal: AbortSignal.timeout(5000) })).text();
  assert.match(html, /<a href="https:\/\/github\.com\/unisong\/agent-title-sync" target="_blank" rel="noopener noreferrer"[^>]*>GitHub 仓库/);
  assert.match(html, /尚未检查 GitHub 正式版/);
  const script = html.match(/<script>([\s\S]+?)<\/script>/)[1];
  const checks = [];
  const refresh = vm.runInNewContext(script.slice(script.indexOf('let versionCheck'), script.indexOf('function refreshCodexSetup')) + '\nrefreshAll;', {
    AbortSignal, pageVersion: running, get: () => ({ classList: { toggle() {} } }),
    document: { querySelector: () => null }, loadHooks() {}, loadSessions() {},
    fetch(route) { checks.push(route); return Response.json({ running, disk, commit }); },
    api(route) { checks.push(route); },
  });
  await refresh();
  await refresh();
  assert.deepEqual(checks, ['/api/version', '/api/version']);
  await api('version/release', null, 404);
  const post = options => fetch(url + '/api/version/release', {
    method: 'POST', signal: AbortSignal.timeout(5000), ...options,
  });
  assert.equal((await post()).status, 403);
  assert.equal((await post({ headers: { 'Content-Type': 'application/json', Origin: 'https://foreign.invalid' } })).status, 403);
  assert.deepEqual(releases, []);

  const headers = { 'Content-Type': 'application/json', Origin: url };
  const response = await post({ headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { latest: manifest.version, status: 'current' });
  assert.deepEqual(releases, ['https://api.github.com/repos/unisong/agent-title-sync/releases/latest']);
  reply = () => { throw new TypeError('mock network failure'); };
  const networkError = await post({ headers });
  assert.equal(networkError.status, 502);
  assert.deepEqual(await networkError.json(), { error: '无法连接 GitHub' });
});

test('GitHub release checks compare numeric versions and reject unstable or malformed metadata', async () => {
  const check = (release, local = '1.5.9') => checkRelease(local, async () => Response.json(release));
  const stable = { tag_name: 'v1.5.10' };
  assert.deepEqual(await check(stable), { latest: '1.5.10', status: 'update' });
  assert.deepEqual(await check(stable, '1.5.10+build'), { latest: '1.5.10', status: 'current' });
  assert.deepEqual(await check(stable, '1.5.10-rc.1'), { latest: '1.5.10', status: 'update' });
  assert.deepEqual(await check(stable, '1.6.0'), { latest: '1.5.10', status: 'ahead' });
  for (const release of [null, { tag_name: ['v1.5.10'] }, { tag_name: 'v1.5.10-rc.1' },
    { ...stable, prerelease: true }, { ...stable, draft: true }]) {
    await assert.rejects(check(release), /无法识别 GitHub 正式版/);
  }
  await assert.rejects(checkRelease('1.5.9', async () => new Response(null, { status: 403 })), /GitHub 请求受限/);
});

async function updateApi(route, body, expected = 200, origin = url) {
  const response = await fetch(url + '/api/update/' + route, {
    method: body ? 'POST' : 'GET', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  const result = await response.json();
  assert.equal(response.status, expected, result.error);
  return result;
}

test('update endpoints require the console origin and reject unconfirmed installation and rollback', async context => {
  const localFetch = globalThis.fetch;
  context.mock.method(globalThis, 'fetch', (request, options) => {
    assert.ok(String(request).startsWith(url + '/'));
    return localFetch(request, options);
  });
  for (const route of ['status', 'health', 'check', 'install', 'rollback']) {
    const body = ['status', 'health'].includes(route) ? undefined : { automatic: false };
    await updateApi(route, body, 403, 'https://other.invalid');
  }
  await updateApi('check', { automatic: 'false' }, 400);
  for (const action of ['install', 'rollback']) {
    await api('update/' + action, { version: '1.6.1' }, 403);
    assert.match((await updateApi(action, { version: '1.6.1' }, 409)).error, /确认已过期/);
    assert.match((await updateApi(action, { version: '1.6.1', token: 'invalid' }, 409)).error, /确认已过期/);
  }
  const health = await updateApi('health');
  assert.equal(health.pid, process.pid);
  assert.equal(health.version, (await api('version')).running.version);
  assert.equal(health.backgroundReady, true);
});

test('daily release checks are opt-in, throttle retries for 24 hours and never install automatically', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  const exists = fs.existsSync;
  const metadata = new Set(['.git', '.agent-title-release.json'].map(name => path.join(config.PROJECT_ROOT, name)));
  context.mock.method(fs, 'existsSync', file => !metadata.has(file) && exists(file));
  const localFetch = globalThis.fetch;
  const requests = [];
  let offline = false;
  context.mock.method(globalThis, 'fetch', (request, options) => {
    if (String(request).startsWith(url + '/')) return localFetch(request, options);
    requests.push(String(request));
    if (offline) throw new TypeError('offline');
    return Response.json({ tag_name: 'v90.0.0', target_commitish: 'a'.repeat(40) });
  });
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  const check = automatic => updateApi('check', { automatic });
  assert.equal(config.defaultConfig().ui.autoCheckUpdates, false);
  assert.equal((await updateApi('status')).autoCheckUpdates, false);
  await api('config', { ui: { autoCheckUpdates: 'true' } }, 500);
  assert.equal((await check(true)).release, undefined);
  assert.equal(requests.length, 0);
  await api('config', { ui: { autoCheckUpdates: true } });
  assert.equal(config.loadConfig().ui.autoCheckUpdates, true);
  const first = await check(true);
  assert.equal(first.release.status, 'update');
  assert.equal(first.installation.kind, 'unknown');
  assert.equal(first.release.installable, false);
  assert.equal(first.autoDue, false);
  assert.deepEqual(requests, ['https://api.github.com/repos/unisong/agent-title-sync/releases/latest']);
  now += 86400000 - 1;
  await check(true);
  assert.equal(requests.length, 1);
  now++;
  offline = true;
  const failure = await check(true);
  assert.match(failure.checkError, /无法连接 GitHub/);
  assert.equal(failure.release, undefined);
  await check(true);
  assert.equal(requests.length, 2);
  assert.deepEqual(await api('ping'), { ok: true, pid: process.pid });
  offline = false;
  const manual = await check(false);
  assert.equal(manual.checkError, '');
  assert.notEqual(manual.token, first.token);
  const stale = await updateApi('install', { token: first.token, version: first.release.latest }, 409);
  assert.match(stale.error, /确认已过期/);
  await api('config', { ui: { autoCheckUpdates: false } });
  assert.equal((await check(false)).autoCheckUpdates, false);
  const final = await updateApi('status');
  assert.equal(final.progress, null);
  assert.equal(requests.length, 4);
});

test('UI idle timeout is configurable, zero disables shutdown, and stale runtime metadata is rejected', async () => {
  const page = await fetch(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="cfgUiIdleMinutes"/);

  const saved = await api('config', { ui: { idleShutdownMinutes: 5 } });
  assert.equal(saved.config.ui.idleShutdownMinutes, 5);
  await api('config', { ui: { idleShutdownMinutes: 0 } });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(await api('ping'), { ok: true, pid: process.pid });
  await api('config', { ui: { idleShutdownMinutes: 4 } }, 500);

  const info = JSON.parse(fs.readFileSync(config.UI_INFO_PATH, 'utf8'));
  config.atomicWriteJson(config.UI_INFO_PATH, { ...info, pid: -1 });
  assert.equal(await findRunningUi(), null);
  config.atomicWriteJson(config.UI_INFO_PATH, info);
});

test('model list uses saved credentials, reads all pages and only publishes names and IDs', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  const apiKey = 'model-test-only';
  config.updateConfig({ llm: { apiKey, baseUrl: 'https://models.invalid/v1/' } });
  const originalFetch = globalThis.fetch;
  let failed = false;
  context.mock.method(globalThis, 'fetch', async (request, options) => {
    if (!String(request).startsWith('https://models.invalid/')) return originalFetch(request, options);
    assert.equal(options.headers.Authorization, 'Bearer ' + apiKey);
    assert.equal(options.redirect, 'error');
    if (failed) return new Response(apiKey, { status: 403 });
    if (request.searchParams.has('after')) {
      assert.equal(request.searchParams.get('after'), 'group/local');
      return Response.json({ data: [{ id: 'group/local', magpie_label: '本地组' }, { id: 'other', apiKey }] });
    }
    assert.equal(request.pathname, '/v1/models');
    return Response.json({ data: [{ id: 'group/local' }], has_more: true, last_id: 'group/local' });
  });
  assert.deepEqual((await api('models')).models, [{ id: 'group/local', label: '本地组' }, { id: 'other' }]);
  failed = true;
  const result = await api('models', null, 502);
  assert.match(result.error, /403/);
  assert.equal(result.error.includes(apiKey), false);
  await api('test-llm', { baseUrl: 'https://other.invalid', model: 'other' }, 400);
  assert.equal(config.loadConfig().llm.model, settings.llm.model);
});

test('web config persists fallback model, protects it from duplicate aliases, resets it on endpoint changes, and tests models independently', async context => {
  const settings = config.loadConfig();
  context.after(() => config.saveConfig(settings));
  const baseUrl = 'https://fallback-config.invalid/v1';
  const saved = await api('config', {
    llm: { baseUrl, model: 'primary-model', fallbackModel: 'backup-model', modelAliases: {} },
  });
  assert.equal(saved.config.llm.model, 'primary-model');
  assert.equal(saved.config.llm.fallbackModel, 'backup-model');
  assert.equal((await api('config')).config.llm.fallbackModel, 'backup-model');

  const duplicate = await api('config', { llm: { fallbackModel: 'primary-model' } }, 500);
  assert.match(duplicate.error, /备选模型/);
  assert.equal((await api('config')).config.llm.fallbackModel, 'backup-model');

  const aliasDuplicate = await api('config', {
    llm: { modelAliases: { 'backup-alias': 'primary-model' }, fallbackModel: 'backup-alias' },
  }, 500);
  assert.match(aliasDuplicate.error, /备选模型/);
  assert.equal((await api('config')).config.llm.fallbackModel, 'backup-model');

  const originalFetch = globalThis.fetch;
  const models = [];
  context.mock.method(globalThis, 'fetch', async (request, options) => {
    if (!String(request).startsWith(baseUrl + '/')) return originalFetch(request, options);
    models.push(JSON.parse(options.body).model);
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      title: '数据库连接池超时', state: 'done', keepTitle: false,
    }) } }] });
  });
  await api('test-llm', { baseUrl, model: 'primary-model' });
  await api('test-llm', { baseUrl, model: 'backup-model' });
  assert.deepEqual(models, ['primary-model', 'backup-model']);
  assert.equal(config.loadConfig().llm.model, 'primary-model');
  assert.equal(config.loadConfig().llm.fallbackModel, 'backup-model');

  const changed = await api('config', { llm: { baseUrl: 'https://new-provider.invalid/v1' } });
  assert.equal(changed.config.llm.fallbackModel, '');
  assert.equal((await api('config')).config.llm.fallbackModel, '');
});

test('web regeneration uses the backup model after a primary 401 and keeps saved model settings', async context => {
  const settings = config.loadConfig();
  const originalAdapter = ADAPTERS.codex;
  context.after(() => {
    ADAPTERS.codex = originalAdapter;
    config.saveConfig(settings);
  });
  const baseUrl = 'https://fallback-regenerate.invalid/v1';
  await api('config', {
    titleStyle: 'keywords', prefixPosition: 'prefix', keywordSeparator: '•',
    llm: { baseUrl, model: 'primary-model', fallbackModel: 'backup-model', modelAliases: {} },
  });
  const sessionId = 'fallback-regenerate-session';
  let title = '✅ 旧标题';
  config.upsertSessionRecord('codex', sessionId, {
    coreTitle: '旧标题', lastWrittenCore: '旧标题', lastWrittenTitle: title,
    status: 'done', statusDetail: 'done', turnCount: 1, llmTitledTurn: 0,
    locked: false, eventId: 'fallback-regenerate-event', cwd: 'F:/Project',
  });
  ADAPTERS.codex = {
    readTitle: async () => ({ rawTitle: title, titleSource: 'unknown', cwd: 'F:/Project' }),
    readContext: async () => ({
      rawTitle: title, titleSource: 'unknown', userMessages: ['修复数据库连接池超时'],
      assistantMessage: '已完成。', cwd: 'F:/Project', transcriptPath: '',
    }),
    writeTitle: async (id, next) => { assert.equal(id, sessionId); title = next; return { ok: true }; },
  };
  const originalFetch = globalThis.fetch;
  const models = [];
  let requests = 0;
  context.mock.method(globalThis, 'fetch', async (request, options) => {
    if (!String(request).startsWith(baseUrl + '/')) return originalFetch(request, options);
    models.push(JSON.parse(options.body).model);
    requests++;
    if (requests === 1) return new Response('', { status: 401 });
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      keyword: '数据库', keepTitle: false, state: 'done',
      summaries: { short: '查超时', standard: '修复连接池超时', detailed: '排查连接池超时并优化重连' },
    }) } }] });
  });

  const candidate = await api('sessions/regenerate', { agent: 'codex', sessionId });
  assert.ok(candidate.candidateId, candidate.error);
  assert.equal(candidate.newTitle, '✅ 数据库 • 修复连接池超时');
  assert.deepEqual(models, ['primary-model', 'backup-model']);
  assert.equal(title, '✅ 旧标题');
  assert.equal(config.loadConfig().llm.model, 'primary-model');
  assert.equal(config.loadConfig().llm.fallbackModel, 'backup-model');

  const adopted = await api('sessions/adopt', { candidateId: candidate.candidateId });
  assert.equal(adopted.ok, true, adopted.error);
  assert.equal(title, candidate.newTitle);
  assert.equal(config.loadConfig().llm.model, 'primary-model');
  assert.equal(config.loadConfig().llm.fallbackModel, 'backup-model');
});

test('web regeneration requires explicit adoption and respects intervening manual edits', async context => {
  const { names, model } = mockOutdated(context, [['one-preview', '✅ 旧标题'], ['two-preview', '✅ 第二条']]);
  const suggest = sessionId => api('sessions/regenerate', { agent: 'codex', sessionId });
  const first = await suggest('one-preview');
  assert.equal(names.get('one-preview'), '✅ 旧标题');
  assert.ok(first.candidateId, first.error);
  const applied = await api('sessions/adopt', { candidateId: first.candidateId, newTitle: '替换候选' });
  assert.ok(applied.ok, applied.error);
  assert.equal(names.get('one-preview'), first.newTitle);
  assert.equal(model.calls, 1);
  await api('sessions/adopt', { candidateId: first.candidateId }, 409);
  const second = await suggest('two-preview');
  names.set('two-preview', '手动设置');
  assert.equal((await api('sessions/adopt', { candidateId: second.candidateId })).skipped, true);
  assert.equal(names.get('two-preview'), '手动设置');
});

test('same-project duplicates use saved candidates across pages and recheck before applying or restoring', async context => {
  const settings = config.loadConfig();
  const adapter = ADAPTERS.codex;
  context.after(() => { ADAPTERS.codex = adapter; config.saveConfig(settings); });
  const { openTitlePreviews } = await import('../src/web-previews.mjs');
  const { titleRuleId } = await import('../src/llm.mjs');
  const cwd = 'F:/Project';
  const rows = [
    { id: 'dupe-first', cwd, title: '✅ Atlas' }, { id: 'dupe-manual', cwd: 'f:\\project\\', title: '⏸️ ATLAS' },
    { id: 'dupe-other', cwd: 'F:/Other', title: '✅ Atlas' }, { id: 'dupe-taken', cwd, title: '暂未占用' },
  ].map((row, index) => ({ agent: 'codex', updatedAt: 10 - index, ...row }));
  for (const row of rows.slice(0, 3)) {
    const coreTitle = row.title.split(' ')[1];
    config.upsertSessionRecord('codex', row.id, { lastWrittenTitle: row.title, lastWrittenCore: coreTitle,
      coreTitle, status: row.id === 'dupe-manual' ? 'waiting' : 'done', eventId: row.id, locked: row.id === 'dupe-manual' });
  }
  const target = { agent: 'codex', sessionId: rows[0].id };
  const original = rows[0].title;
  const suggestion = 'Atlas 处理库存更新';
  const cache = openTitlePreviews();
  cache.save(target, { ...target, ok: true, eventId: target.sessionId, oldTitle: original, titleRule: titleRuleId(settings),
    titles: { standard: suggestion }, newTitle: '✅ ' + suggestion });
  cache.flush();
  let offline = false;
  ADAPTERS.codex = {
    listSessions: async () => rows,
    readTitle: async id => ({ offline, rawTitle: rows.find(row => row.id === id).title }),
    writeTitle: async (id, title) => { rows.find(row => row.id === id).title = title; return { ok: true }; },
  };
  const first = await api('sessions?agent=codex&duplicates=true&limit=1');
  assert.equal(first.duplicateCount, 2);
  assert.equal(first.sessions[0].duplicateSuggestion, suggestion);
  const last = await api('sessions?agent=codex&duplicates=true&offset=1');
  assert.equal(last.sessions.length, 1);
  assert.equal(last.sessions[0].duplicateSuggestion, undefined);
  const change = { ...target, scope: 'codex', expectedTitle: original, eventId: target.sessionId, coreTitle: suggestion };
  assert.equal((await api('duplicates/apply', { ...change, coreTitle: '伪造' })).ok, false);
  rows[3].title = suggestion;
  assert.equal((await api('duplicates/apply', change)).ok, false);
  rows[3].title = '未占用';
  assert.equal((await api('duplicates/apply', change)).locked, true);
  assert.equal((await api('sessions?agent=codex&duplicates=true')).duplicateCount, 0);
  const history = await api('history', target);
  assert.deepEqual(history.items.map(item => item.source), ['duplicate', 'tool']);
  const restore = { ...target, id: history.items[1].id, eventId: history.eventId, expectedTitle: history.currentTitle };
  offline = true;
  assert.ok((await api('history', target)).items.every(item => !item.restorable));
  offline = false;
  assert.equal((await api('history/restore', restore)).title, original);
  assert.equal((await api('history/restore', restore)).ok, false);
  assert.equal(rows[1].title, '⏸️ ATLAS');
});

test('only legacy default title limits migrate to 60 and explicit settings survive a reload', async context => {
  const original = config.loadConfig();
  context.after(() => config.saveConfig(original));
  assert.equal(config.defaultConfig().llm.maxTitleChars, 60);
  for (const limit of [8, 18, 22, 28, 80]) {
    config.atomicWriteJson(config.CONFIG_PATH, { ...original, version: 1, llm: { ...original.llm, maxTitleChars: limit } });
    const migrated = (await api('config')).config;
    assert.equal(migrated.version, 2);
    assert.equal(migrated.llm.maxTitleChars, [22, 28].includes(limit) ? 60 : limit);
  }
  for (const maxTitleChars of [22, 28]) {
    await api('config', { llm: { maxTitleChars } });
    const saved = (await api('config')).config;
    assert.equal(saved.version, 2);
    assert.equal(saved.llm.maxTitleChars, maxTitleChars);
  }
});

test('web settings preview uses client overrides without persisting them or exposing the model key', async () => {
  const html = await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text();
  const ids = [...html.split('<script>')[0].matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(ids.filter((id, index) => ids.indexOf(id) !== index), []);
  assert.doesNotThrow(() => new vm.Script(html.match(/<script>([\s\S]+?)<\/script>/)[1]));
  assert.match(html, /id="cfgMaxChars"[^>]*min="8"[^>]*max="80"[^>]*value="60"/);
  config.saveConfig({ llm: { apiKey: 'test-key' } });
  const data = await api('config');
  assert.equal(Object.hasOwn(data.config.llm, 'apiKey'), false);
  const settings = data.config;
  settings.prefixStyle = 'custom';
  settings.prefixes = { running: '忙', review: '验', done: '' };
  settings.agents.codex.prefixPosition = 'suffix';
  settings.agents.codex.titleLength = 'short';
  const { rows } = await api('style-preview', { config: settings, agent: 'codex' });
  assert.match(rows[0].title, / 忙$/);
  assert.match(rows.find(row => row.status === 'review').title, / 验$/);
  assert.equal(rows.find(row => row.status === 'done').title, rows[0].title.slice(0, -2));
  assert.ok(rows.find(row => row.status === 'locked').title.includes('【Atlas】  v2.3  联调记录'));
  const globalPreview = previewStyle(settings, 'all');
  assert.match(globalPreview.rows[0].title, /^忙 /);
  assert.notEqual(config.loadConfig().prefixStyle, 'custom');
  const saved = await api('config', { llm: { maxTitleChars: 18 }, agents: { codex: { reconcile: false } } });
  assert.equal(saved.config.agents.codex.reconcile, false);
  assert.equal(Object.hasOwn(saved.config.llm, 'apiKey'), false);
  assert.equal(config.loadConfig().llm.apiKey, 'test-key');
});

test('batch selection promotes individual choices and restores unchecked rows', async () => {
  const html = await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text();
  const script = html.match(/<script>([\s\S]+?)<\/script>/)?.[1];
  assert.ok(script);
  const renderStart = script.indexOf('function renderBatch');
  const selectionStart = script.indexOf('const orderRows = () => {', renderStart);
  const groupLoopStart = script.indexOf('  for (const [toggle, controls] of groups) {\n    toggle.parentElement.hidden', selectionStart);
  assert.ok(renderStart >= 0 && selectionStart > renderStart && groupLoopStart > selectionStart);

  const rows = [0, 1, 2, 3].map(index => ({ index }));
  const first = { dataset: { idx: '1', kind: 'apply' }, checked: false, matches: selector => selector === '.bf-chk' };
  const second = { dataset: { idx: '3', kind: 'apply' }, checked: false, matches: selector => selector === '.bf-chk' };
  const toggle = id => ({ id, checked: false, indeterminate: false });
  const groups = [[toggle('pickAllPending'), []], [toggle('pickAllApply'), [first, second]],
    [toggle('pickAllRetry'), []], [toggle('pickAllStale'), []]];
  const body = { rows: [...rows], replaceChildren(...nextRows) { this.rows = nextRows; } };
  const box = { scrollTop: 24 };
  const elements = new Map(['previewOutdated', 'generateAll', 'retryOutdated', 'staleOutdated', 'btnApplyBf', 'batchSummary']
    .map(id => [id, { hidden: false, disabled: false, textContent: '' }]));
  const context = {
    applyBoxes: [first, second], batchMode: 'full', body, box, groups, items: rows.map(() => ({ applied: false })),
    orderKey: 'batchOrder.full.codex.current', outdated: false, pendingBoxes: [], pinned: [], previewId: 'preview-test',
    result: { full: true, remaining: 0, stage: null, items: [] }, retryBoxes: [], staleBoxes: [], summary: '',
    rows, rowsByIndex: new Map(rows.map((row, index) => [index, row])),
    get: id => elements.get(id), rememberChoice() {}, savePreference() {},
  };
  const selectionCode = script.slice(selectionStart, groupLoopStart);
  const count = vm.runInNewContext(selectionCode + '\ncount;', context);
  const order = () => body.rows.map(row => row.index);

  first.checked = true;
  count({ target: first });
  assert.deepEqual(order(), [1, 0, 2, 3]);

  second.checked = true;
  count({ target: second });
  assert.deepEqual(order(), [1, 3, 0, 2]);

  first.checked = false;
  count({ target: first });
  assert.deepEqual(order(), [3, 0, 1, 2]);

  second.checked = false;
  count({ target: second });
  assert.deepEqual(order(), [0, 1, 2, 3]);
});

test('unavailable hook targets are not reported as successfully installed', async () => {
  const result = await api('hooks', { agent: 'cursor', action: 'install' });
  assert.equal(result.ok, false);
  assert.ok(result.result.cursor.skipped);
});

test('the served page guides Codex setup from install to trust to the first actual event', async () => {
  const html = await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text();
  const script = html.match(/<script>([\s\S]+?)<\/script>/)[1];
  new vm.Script(script);
  const elements = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, { dataset: {} }]));
  const get = id => elements.get(id);
  const messages = [];
  const render = vm.runInNewContext(script.slice(script.indexOf('function showCodexSetup('), script.indexOf('async function manageHooks(')) + '\nrenderHooks', {
    get, document: { getElementById: get }, toast: message => messages.push(message),
    fmtTime: String, esc: String, updateGlobalBadge() {},
  });
  const data = await api('status?scope=codex');
  assert.deepEqual(Object.keys(data.hooks), ['codex']);
  assert.equal(data.agy, undefined);
  const hook = data.hooks.codex;
  const panel = get('codexSetup');
  data.agy = { ok: false };
  data.syncHealth.codex = { pending: 2, pendingDone: 1, lastHookAt: null };
  hook.status = 'not_installed';
  render(data);
  assert.equal(get('codexInstall').hidden, false);
  assert.match(get('syncHealth').textContent, /尚未收到 Codex 钩子事件/);
  assert.match(get('syncHealth').textContent, /1 条会话可补完成标记/);
  Object.assign(hook, { status: 'untrusted', trustedEnabledCount: 0, expectedCount: 4, untrustedEvents: ['userPromptSubmit', 'stop'] });
  data.canOpenCodexCli = true;
  data.codexCommand = "& 'D:\\Apps\\Codex.exe' --no-daemon";
  render(data);
  assert.match(get('codexHeading').textContent, /0\/4/);
  assert.match(get('codexHint').textContent, /\/hooks/);
  assert.match(get('codexHint').textContent, /Review hooks/);
  assert.match(get('codexPending').textContent, /UserPromptSubmit、Stop/);
  assert.equal(get('codexCommand').textContent, data.codexCommand);
  assert.equal(get('codexManual').hidden, false);
  assert.equal(get('codexInstall').hidden, true);
  assert.equal(get('codexOpen').hidden, false);
  assert.equal(get('codexCopy').hidden, false);
  assert.doesNotMatch(get('codexHint').textContent, /Trust all/i);
  assert.equal(get('codexReviewHelp').hidden, false);
  assert.match(html, /Installed 是已安装数，Active 是已启用数，Review 是待审核数/);
  hook.onlyTitleHooksPending = true;
  data.cliRunning = true;
  render(data);
  assert.match(get('codexHint').textContent, /第 2 项 Trust all and continue/);
  assert.match(get('codexLaunchStatus').textContent, /终端正在运行/);
  data.cliRunning = false;
  render(data);
  assert.match(get('codexLaunchStatus').textContent, /已退出/);
  assert.equal(get('codexManual').open, true);
  data.canOpenCodexCli = false;
  render(data);
  assert.equal(get('codexOpen').hidden, true);
  assert.match(get('codexHint').textContent, /终端运行 codex/);
  data.config.agents.codex.protectionMode = 'manual';
  render(data);
  assert.equal(panel.hidden, true);
  delete data.config.agents.codex.protectionMode;
  Object.assign(hook, { status: 'installed', trustedEnabledCount: 4 });
  render(data);
  assert.equal(panel.hidden, false);
  assert.match(get('codexHeading').textContent, /等待首次触发.*4\/4/);
  assert.equal(get('codexCopy').hidden, true);
  assert.match(get('codexHint').textContent, /关闭 CLI.*新建会话/);
  assert.equal(get('codexReviewHelp').hidden, true);
  hook.configuredAt = Date.now();
  data.syncHealth.codex.lastHookAt = hook.configuredAt - 1000;
  data.syncHealth.codex.lastWriteAt = hook.configuredAt + 500;
  render(data);
  assert.equal(panel.hidden, false);
  assert.match(get('codexHeading').textContent, /等待首次触发/);
  data.syncHealth.codex.lastHookAt = hook.configuredAt + 1000;
  render(data);
  assert.equal(panel.hidden, false);
  assert.match(get('codexHeading').textContent, /等待标题写入/);
  data.syncHealth.codex.lastHookError = 'locked';
  render(data);
  assert.match(get('codexHeading').textContent, /写入失败/);
  data.syncHealth.codex.lastHookError = '';
  data.syncHealth.codex.lastHookWriteAt = hook.configuredAt + 1500;
  data.syncHealth.codex.lastHookHasSummary = false;
  render(data);
  assert.equal(get('codexDone').hidden, true);
  assert.match(get('codexHeading').textContent, /等待 AI 标题/);
  data.syncHealth.codex.lastHookLocked = true;
  render(data);
  assert.equal(panel.hidden, true);
  assert.doesNotMatch(get('syncHealth').textContent, /标题受保护|尚无 AI 标题/);
  assert.match(html, /标题受保护 · .*s.lockReason/);
  data.syncHealth.codex.lastHookLocked = false;
  data.syncHealth.codex.lastHookModelError = '摘要模型响应超时';
  render(data);
  assert.equal(panel.hidden, false);
  assert.match(get('codexHeading').textContent, /摘要生成失败/);
  assert.match(get('codexHint').textContent, /摘要模型响应超时/);
  data.syncHealth.codex.lastHookModelError = '';
  data.syncHealth.codex.lastHookHasSummary = true;
  render(data);
  assert.equal(panel.hidden, false);
  assert.equal(get('codexDone').hidden, false);
  assert.match(get('codexHint').textContent, /已收到 Codex 钩子事件/);
  assert.match(get('codexHeading').textContent, /标题已保存/);
  get('codexDone').onclick();
  render(data);
  assert.equal(panel.hidden, true);
  Object.assign(data.syncHealth.codex, {
    lastSuccessfulSummaryAt: hook.configuredAt + 1500, lastHookAt: hook.configuredAt + 5000,
    lastHookWriteAt: hook.configuredAt + 5100, lastHookHasSummary: false,
  });
  render(data);
  assert.equal(panel.hidden, true);
  data.syncHealth.codex.lastHookModelError = '摘要模型响应超时';
  render(data);
  assert.equal(panel.hidden, true);
  assert.match(get('syncHealth').textContent, /摘要生成失败，摘要模型响应超时/);
  data.syncHealth.codex.otherHookFailureAt = hook.configuredAt + 3000;
  render(data);
  assert.equal(panel.hidden, false);
  assert.match(get('codexHeading').textContent, /摘要生成失败/);
  data.syncHealth.codex.lastHookModelError = '';
  render(data);
  assert.equal(panel.hidden, true);
  hook.status = 'disabled';
  render(data);
  assert.equal(panel.hidden, false);
  assert.match(get('codexHeading').textContent, /钩子被禁用/);
  hook.status = 'installed';
  hook.configuredAt += 6000;
  render(data);
  assert.equal(panel.hidden, false);
  assert.match(get('codexHeading').textContent, /等待首次触发/);
});

test('Codex setup uses confirmed hook successes across sessions and scopes model errors to their own rows', async context => {
  const previous = ADAPTERS.codex;
  context.after(() => { ADAPTERS.codex = previous; });
  const now = Date.now();
  const recent = async () => (await api('status?scope=codex')).syncHealth.codex;
  const save = (id, offset, extra) => config.upsertSessionRecord('codex', id, {
    lastHookAt: now + offset, lastHookWriteAt: now + offset + 1, lastWrittenTitle: id, lastWrittenCore: id, coreTitle: id, ...extra,
  });
  const ids = ['setup-first', 'setup-locked', 'setup-failed'];
  ADAPTERS.codex = { listSessions: async () => ids.map(id => ({ id, agent: 'codex', title: id })) };
  save(ids[0], 10, { titles: { standard: ids[0] }, llmTitledTurn: 1 });
  save(ids[1], 20, { locked: true });
  const protectedHealth = await recent();
  assert.equal(protectedHealth.lastHookLocked, true);
  assert.equal(Date.parse(protectedHealth.lastSuccessfulSummaryAt), now + 11);
  assert.equal(Date.parse(protectedHealth.lastSuccessfulWriteAt), now + 21);
  save(ids[2], 30, { lastHookModelError: '超时' });
  assert.equal((await recent()).otherHookFailureAt, null);
  const rows = (await api('sessions?agent=codex')).sessions;
  assert.deepEqual(rows.filter(row => row.lastHookModelError).map(row => row.id), [ids[2]]);
  config.appendEventLog({ agent: 'codex', sessionId: ids[0], event: 'start', action: 'llm', ok: true, ts: new Date(now + 11).toISOString() });
  save(ids[0], 40, { lastHookModelError: '超时' });
  const repeated = await recent();
  assert.equal(Date.parse(repeated.lastSuccessfulSummaryAt), now + 11);
  assert.equal(Date.parse(repeated.otherHookFailureAt), now + 30);
});

test('setup polling checks trust changes and CLI exit, then watches for title writes only after trust', async () => {
  const html = await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text();
  const script = html.match(/<script>([\s\S]+?)<\/script>/)[1];
  const state = await api('codex/setup-state');
  const panel = { dataset: { step: 'review', revision: state.setupRevision, writeRevision: state.writeRevision, cliRunning: 'true' } };
  let refreshes = 0;
  const watch = vm.runInNewContext(script.slice(script.indexOf('let checkingSetup'), script.indexOf('const setupTimer')) + '\nwatchCodexSetup', {
    get: id => id === 'codexSetup' ? panel : {}, document: { hidden: false }, changingHooks: false, hookRevision: 0, AbortSignal,
    api: async () => state, loadHooks: () => refreshes++,
  });
  state.cliRunning = true;
  state.writeRevision += '1';
  await watch();
  assert.equal(refreshes, 0);
  state.cliRunning = false;
  await watch();
  assert.equal(refreshes, 1);
  state.cliRunning = true;
  state.setupRevision += '1';
  await watch();
  assert.equal(refreshes, 2);
  panel.dataset.revision = state.setupRevision;
  panel.dataset.step = 'test';
  await watch();
  assert.equal(refreshes, 3);
  panel.dataset.step = 'done';
  await watch();
  assert.equal(refreshes, 3);
});

test('web installation distinguishes a saved configuration from unavailable Codex verification', async context => {
  const exe = process.env.AGENT_TITLE_SYNC_CODEX_EXE;
  process.env.AGENT_TITLE_SYNC_CODEX_EXE = path.join(home, 'absent-codex');
  const hooksFile = path.join(home, '.codex', 'hooks.json');
  fs.mkdirSync(path.dirname(hooksFile), { recursive: true });
  assert.ok(!fs.existsSync(hooksFile));
  context.after(() => {
    if (exe === undefined) delete process.env.AGENT_TITLE_SYNC_CODEX_EXE;
    else process.env.AGENT_TITLE_SYNC_CODEX_EXE = exe;
    fs.rmSync(hooksFile, { force: true });
  });
  const response = await api('hooks', { action: 'install', agent: 'codex' });
  assert.equal(response.ok, true);
  assert.equal(response.result.codex.ready, false);
  assert.equal(response.result.codex.hookStatus.status, 'unverified');
  assert.deepEqual(response.diagnostics.hooks.codex, response.result.codex.hookStatus);
  assert.equal(response.diagnostics.canOpenCodexCli, false);
  await api('codex/open-cli', {}, 403);
  const denied = await fetch(url + '/api/codex/open-cli', {
    method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000),
  });
  assert.equal(denied.status, 409);
});

test('progress previews inherit scope, honor marker visibility and only change running titles', async context => {
  const original = config.loadConfig();
  context.after(() => config.saveConfig(original));
  const settings = config.defaultConfig();
  const plain = previewStyle(settings, 'codex');
  settings.progressMode = 'detailed';
  const detailed = await api('style-preview', { config: settings, agent: 'codex' });
  assert.match(detailed.rows[0].title, /^🧪 测试中 2\/5 /);
  assert.deepEqual(detailed.rows.slice(1), plain.rows.slice(1));
  for (const client of ['cursor', 'workbuddy', 'gemini', 'opencode', 'antigravity']) {
    const preview = previewStyle(settings, client);
    assert.match(preview.unsupported, /仅支持基础/);
    assert.equal(preview.rows[0].title, plain.rows[0].title);
  }
  settings.agents.codex.reconcile = false;
  assert.match(previewStyle(settings, 'codex').unsupported, /自动补齐/);
  assert.equal(previewStyle(settings, 'codex').rows[0].title, plain.rows[0].title);
  settings.agents.codex.reconcile = true;
  settings.llm.maxTitleChars = 14;
  assert.equal(previewStyle(settings, 'codex').rows[0].title, plain.rows[0].title);
  settings.llm.maxTitleChars = 60;
  settings.agents.dsh.prefixStyle = 'custom';
  settings.agents.dsh.prefixes = { running: '忙'.repeat(15) };
  const constrained = previewStyle(settings, 'dsh').rows[0].title;
  assert.ok(Buffer.byteLength(constrained) <= 80);
  assert.equal(constrained, '忙'.repeat(15) + ' 数据库连接池超时与重连');
  settings.agents.codex.progressMode = 'stage';
  assert.match(previewStyle(settings, 'codex').rows[0].title, /^🧪 测试中 数据库/);
  settings.agents.codex.progressMode = 'basic';
  assert.deepEqual(previewStyle(settings, 'codex'), plain);
  settings.agents.codex.progressMode = null;
  settings.agents.codex.prefixStyle = 'custom';
  settings.agents.codex.prefixes = { running: '' };
  assert.match(previewStyle(settings, 'codex').rows[0].title, /^数据库/);
  settings.agents.codex.prefixes.running = '忙';
  assert.match(previewStyle(settings, 'codex').rows[0].title, /^忙 测试中 2\/5 /);
  settings.agents.codex.statusPrefix = false;
  assert.match(previewStyle(settings, 'codex').rows[0].title, /^数据库/);
  const data = await api('config', { progressMode: 'stage', stallMinutes: 0, agents: { codex: { progressMode: 'detailed' } } });
  assert.equal(data.config.progressMode, 'stage');
  assert.equal(data.config.agents.codex.progressMode, 'detailed');
  assert.equal(data.config.stallMinutes, 0);
  assert.throws(() => config.updateConfig({ stallMinutes: 4 }), /5–1440/);
  assert.equal(config.loadConfig().stallMinutes, 0);
});

test('attention totals ignore pagination, respect search and distinguish blocked, interrupted and inactive work', async context => {
  const original = ADAPTERS.codex;
  context.after(() => { ADAPTERS.codex = original; });
  const at = Date.now() - 40 * 60000;
  const entries = ['waiting', 'permission', 'review', 'error', 'interrupted', 'running', 'done'].map(detail => {
    const id = 'attention-' + detail;
    const status = ['permission', 'review'].includes(detail) ? 'waiting' : detail === 'interrupted' ? 'error' : detail;
    config.upsertSessionRecord('codex', id, { lastWrittenTitle: id, lastWrittenCore: id, coreTitle: id, status, statusDetail: detail });
    const activity = detail === 'running' ? { event: 'start', at, progress: { activityAt: at, inFlight: false, phase: 'test', completed: 2, total: 5 } } : undefined;
    return { id, title: id, agent: 'codex', activity, offline: detail === 'waiting' };
  });
  ADAPTERS.codex = { listSessions: async () => entries };
  const first = await api('sessions?agent=codex&attention=attention&limit=1');
  assert.deepEqual(first.counts, { attention: 5, waiting: 1, permission: 1, review: 1, error: 1, stalled: 1 });
  assert.equal(first.sessions[0].attention, 'permission');
  assert.equal(first.offlineAttention, 1);
  assert.ok(first.hasMore);
  const waiting = await api('sessions?agent=codex&attention=waiting&status=error');
  assert.deepEqual(waiting.sessions.map(row => row.statusDetail), ['waiting']);
  entries.push({ agent: 'codex', id: 'unknown-name', title: '未知来源' }, { agent: 'codex', id: 'manual-name', title: '手动名称', titleSource: 'manual' });
  assert.deepEqual((await api('sessions?agent=codex&status=unverified')).sessions.map(row => row.id), ['unknown-name']);
  assert.equal((await api('sessions?agent=codex&status=protected')).sessions.length, 2);
  assert.deepEqual((await api('sessions?agent=codex&status=protected&attention=waiting')).sessions.map(row => row.statusDetail), ['waiting']);
  assert.equal((await api('sessions?agent=codex&status=waiting')).sessions.length, 3);
  assert.equal((await api('sessions?agent=codex&status=error')).sessions.length, 2);
  const stalled = await api('sessions?agent=codex&attention=stalled&query=running');
  assert.equal(stalled.counts.attention, 1);
  assert.equal(stalled.offlineAttention, 0);
  assert.equal(stalled.sessions[0].status, 'running');
  assert.match(stalled.sessions[0].reason, /分钟/);
  assert.equal(stalled.sessions[0].progress.label, '测试中');
  assert.equal(stalled.sessions[0].progress.completed, 2);
  assert.equal(stalled.sessions[0].progress.total, 5);
  await api('sessions?agent=codex&attention=bad-filter', null, 400);
});

test('keyword previews inherit the saved style and include progress and spaces in the title limit', async () => {
  const settings = config.defaultConfig();
  settings.titleStyle = 'keywords';
  settings.prefixStyle = 'focus';
  for (const [length, summary] of Object.entries({ short: '排查超时', standard: '修复连接池超时', detailed: '排查连接池超时并优化断线重连' })) {
    settings.agents.codex.titleLength = length;
    const { rows } = await api('style-preview', { config: settings, agent: 'codex' });
    const title = '数据库 • ' + summary;
    assert.equal(rows.find(row => row.status === 'running').title, '⏳ ' + title);
    for (const status of ['done', 'interrupted', 'unknown']) assert.equal(rows.find(row => row.status === status).title, title);
  }
  settings.keywordSeparator = '›';
  assert.match(previewStyle(settings, 'codex').rows.find(row => row.status === 'done').title, /数据库 › /);
  settings.llm.maxTitleChars = 8;
  const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });
  for (const position of ['prefix', 'suffix']) {
    settings.agents.codex.prefixPosition = position;
    const { rows } = previewStyle(settings, 'codex');
    for (const row of rows.slice(0, 8)) {
      assert.match(row.title, / › /);
      assert.ok([...graphemes.segment(row.title)].length <= 8, row.title);
    }
    assert.match(rows.find(row => row.status === 'waiting').title, position === 'prefix' ? /^⏸️ / : / ⏸️$/);
    assert.ok(rows.find(row => row.status === 'locked').title.includes('【Atlas】  v2.3  联调记录'));
  }
  settings.agents.codex.titleStyle = 'topic';
  assert.doesNotMatch(previewStyle(settings, 'codex').rows[0].title, / · /);
  assert.equal(config.loadConfig().titleStyle, 'topic');
});

test('session pages, full locks and preview snapshots only affect selected sessions', async context => {
  const original = ADAPTERS.codex;
  context.after(() => { ADAPTERS.codex = original; });
  const entries = ['alpha', 'bravo', 'charlie', 'child'].map((id, index) => ({
    agent: 'codex', id, title: '✅ ' + id, internal: id === 'child', updatedAt: 100 - index,
  }));
  for (const entry of entries) {
    config.upsertSessionRecord('codex', entry.id, { lastWrittenTitle: entry.title, lastWrittenCore: entry.id,
      status: 'done', coreTitle: entry.id, locked: false });
  }
  ADAPTERS.codex = {
    listSessions: async ({ limit, includeInternal }) => entries.filter(row => !row.internal || includeInternal).slice(0, limit),
    readTitle: async id => ({ rawTitle: entries.find(row => row.id === id).title }),
    writeTitle: async (id, title) => {
      entries.find(row => row.id === id).title = title;
      return { ok: true };
    },
  };
  const first = await api('sessions?agent=codex&limit=2');
  assert.equal(first.sessions.length, 2);
  assert.equal(first.hasMore, true);
  const last = await api('sessions?agent=codex&limit=2&offset=2');
  assert.deepEqual(last.sessions.map(row => row.id), ['charlie']);
  assert.equal(last.hasMore, false);
  assert.equal((await api('sessions?agent=codex&includeInternal=true')).sessions.length, 4);
  await api('sessions/lock', { agent: 'codex', sessionId: 'bravo', locked: true, fullyLocked: true });
  assert.equal(config.getSessionRecord('codex', 'bravo').fullyLocked, true);
  await api('config', { prefixPosition: 'suffix' });
  const preview = await api('restyle', { agent: 'codex', limit: 10 });
  assert.deepEqual(preview.items.map(row => row.sessionId), ['alpha', 'charlie']);
  assert.equal(entries[0].title, '✅ alpha');
  const selection = { previewId: preview.previewId, indices: [0, 0] };
  await api('apply-preview', { ...selection, indices: [100] }, 400);
  const applied = await api('apply-preview', selection);
  assert.equal(applied.succeeded, 1);
  assert.equal(entries[0].title, 'alpha ✅');
  assert.equal(entries[2].title, '✅ charlie');
  await api('apply-preview', selection, 409);
  assert.ok(applied.remainingPreview?.previewId);
  assert.equal(applied.remainingPreview.items.length, 1);
  const rest = await api('apply-preview', { previewId: applied.remainingPreview.previewId, indices: [0] });
  assert.equal(rest.succeeded, 1);
  assert.equal((await api('restore', { snapshotId: rest.snapshotId })).restored, 1);
  await api('restore', { snapshotPath: applied.snapshotPath }, 409);
  const restored = await api('restore', { snapshotId: applied.snapshotId });
  assert.equal(restored.restored, 1);
  assert.equal(entries[0].title, '✅ alpha');
  await api('restore', { snapshotId: applied.snapshotId }, 409);
  const stale = await api('restyle', { agent: 'codex', limit: 10 });
  const index = stale.items.findIndex(item => item.sessionId === 'charlie');
  assert.ok(index >= 0);
  entries[2].title = 'FPGA';
  const conflict = await api('apply-preview', { previewId: stale.previewId, indices: [index] });
  assert.equal(conflict.succeeded, 0);
  assert.equal(conflict.skipped, 1);
  assert.ok(conflict.items[0].error);
  assert.equal(entries[2].title, 'FPGA');
});

test('outdated selection generates only checked indices and stale refresh keeps other previews', async context => {
  const { model, scan } = mockOutdated(context, [['pending-a', '✅ 第一条旧标题'], ['pending-b', '✅ 第二条旧标题']]);
  const initial = await scan();
  await api('outdated', { scanId: initial.scanId, action: 'preview', indices: [1] });
  assert.equal(model.calls, 1);
  await api('outdated', { agent: 'codex' }).then(result => assert.equal(result.items[0].pending, true));
  const ready = await scan();
  assert.equal(ready.items.filter(item => item.pending).length, 1);
  const generated = ready.items.findIndex(item => item.pending);
  await api('outdated', { scanId: ready.scanId, action: 'preview', indices: [99] }, 400);

  await api('outdated', { scanId: ready.scanId, action: 'preview', indices: [generated] });
  assert.equal(model.calls, 2);
  await api('config', { llm: { customInstruction: '摘要改为强调技术决策' } });
  const stale = await scan();
  assert.ok(stale.items.some(item => item.stale));
  const staleIndex = stale.items.findIndex(item => item.stale);
  await api('outdated', { scanId: stale.scanId, action: 'stale', indices: [staleIndex + 100] }, 400);
  const refreshed = await api('outdated', { scanId: stale.scanId, action: 'stale', indices: [staleIndex] });
  assert.equal(model.calls, 3);
  assert.equal(refreshed.items.filter(item => item.ok && !item.skipped && !item.applied && item.newTitle).length, 1);
  assert.ok(refreshed.items.some(item => item.ok && !item.skipped && !item.applied && item.newTitle));
});

function mockOutdated(context, entries) {
  const original = ADAPTERS.codex;
  const settings = config.loadConfig();
  context.after(() => { ADAPTERS.codex = original; config.saveConfig(settings); });
  const names = new Map(entries);
  const report = [...names].map(([sessionId, newTitle]) => {
    const coreTitle = newTitle.slice(2);
    config.upsertSessionRecord('codex', sessionId, { lastWrittenTitle: newTitle, lastWrittenCore: coreTitle, coreTitle,
      status: 'done', turnCount: 1, llmTitledTurn: 1 });
    return { agent: 'codex', sessionId, ok: true, oldTitle: 'Original title', newTitle, source: 'llm' };
  });
  config.updateConfig({ titleStyle: 'keywords', prefixPosition: 'prefix', llm: { enabled: true, apiKey: '', baseUrl: 'https://mock.invalid' } });
  config.atomicWriteJson(path.join(config.BACKUPS_DIR, 'backfill-report-test.json'), { dryRun: false, items: report });
  const model = { calls: 0, fail: false };
  const originalFetch = globalThis.fetch;
  context.mock.method(globalThis, 'fetch', async (request, options) => {
    if (!String(request).startsWith('https://mock.invalid/')) return originalFetch(request, options);
    model.calls++;
    if (model.beforeReply) await model.beforeReply();
    if (model.fail) return new Response(null, { status: 503 });
    const content = JSON.stringify({ keepTitle: false, state: 'done', keyword: '数据库',
      summaries: { short: '查超时', standard: '修复连接池超时', detailed: '排查超时并优化断线重连' } });
    return Response.json({ choices: [{ message: { content } }] });
  });
  ADAPTERS.codex = {
    listSessions: async () => [...names].map(([id, title]) => ({ agent: 'codex', id, title })),
    readContext: async id => ({ rawTitle: names.get(id), userMessages: ['修复数据库连接池超时'] }),
    writeTitle: async (id, title) => { names.set(id, title); return { ok: true }; },
  };
  const scan = () => api('outdated', { agent: 'codex' });
  return { names, model, scan };
}

test('full scan includes current titles, isolates drafts, protects manual edits and supports undo', async context => {
  const { names, model, scan } = mockOutdated(context, [
    ['full-current', '✅ 当前规则'], ['full-old', '✅ 旧版标题'], ['full-hand', '✅ 初始标题'], ['full-active', '✅ 进行中'],
  ]);
  const { titleRuleId } = await import('../src/llm.mjs');
  config.upsertSessionRecord('codex', 'full-current', { titleRule: titleRuleId(config.forAgent(config.loadConfig(), 'codex')) });
  config.upsertSessionRecord('codex', 'full-active', { status: 'running' });
  names.set('full-hand', '手动命名');
  const full = () => api('outdated', { agent: 'codex', full: true });
  const initial = await full();
  assert.equal(initial.full, true);
  assert.deepEqual(initial.counts, { all: 4, offline: 0, protected: 1, running: 1, excluded: 0 });
  assert.equal(initial.total, 2);
  await api('outdated', { scanId: initial.scanId, action: 'apply' }, 409);
  assert.equal(model.calls, 0);
  const preview = await api('outdated', { scanId: initial.scanId, action: 'regenerate' });
  assert.equal(names.get('full-current'), '✅ 当前规则');
  const legacy = await scan();
  assert.deepEqual(legacy.items.map(row => row.sessionId), ['full-old']);
  assert.equal(legacy.items[0].pending, true);
  const reopened = await full();
  assert.equal(model.calls, 2);
  assert.deepEqual(reopened.items.map(row => row.candidateId), preview.items.map(row => row.candidateId));
  names.set('full-old', '预览后手动改名');
  const applied = await api('apply-preview', { previewId: reopened.previewId, indices: [0, 1] });
  assert.equal(applied.succeeded, 1);
  assert.equal(applied.skipped, 1);
  assert.equal(names.get('full-current'), '✅ 数据库 • 修复连接池超时');
  const afterWrite = await full();
  assert.equal(afterWrite.items.find(row => row.sessionId === 'full-current').adopted, true);
  assert.equal(afterWrite.previewId, null);
  assert.equal((await api('restore', { snapshotId: applied.snapshotId })).restored, 1);
  assert.equal(names.get('full-current'), '✅ 当前规则');
  assert.equal(names.get('full-old'), '预览后手动改名');
  assert.equal(names.get('full-hand'), '手动命名');
});

test('full generation pauses after in-flight requests and resumes only unfinished rows', async context => {
  const entries = Array.from({ length: 14 }, (_, index) => ['pause-' + index, '✅ 原始名称' + index]);
  const { names, model } = mockOutdated(context, entries);
  const { scanId } = await api('outdated', { agent: 'codex', full: true });
  let pause;
  model.beforeReply = () => pause ??= api('outdated', { scanId, action: 'progress' }).then(async progress => {
    await api('outdated', { scanId, action: 'pause' });
    return progress;
  });
  const paused = await api('outdated', { scanId, action: 'regenerate' });
  const progress = await pause;
  assert.equal(progress.stage, 'llm');
  assert.equal(progress.total, entries.length);
  assert.ok(paused.remaining > 0 && paused.remaining < entries.length);
  assert.equal(model.calls + paused.remaining, entries.length);
  model.beforeReply = null;
  const reopened = await api('outdated', { agent: 'codex', full: true });
  assert.equal(reopened.remaining, paused.remaining);
  assert.equal(reopened.items.filter(row => row.newTitle).length, model.calls);
  const completed = await api('outdated', { scanId: reopened.scanId, action: 'resume' });
  assert.equal(completed.remaining, 0);
  assert.ok(completed.items.every(row => row.ok && row.newTitle));
  assert.equal(model.calls, entries.length);
  assert.deepEqual([...names], entries);
});

test('outdated scan pins proven legacy titles, reuses remaining previews and rolls back same-name updates', async context => {
  const { names, model, scan } = mockOutdated(context, [
    ['legacy', '✅ 旧版会话标题'], ['edited', '✅ 手写标题'], ['same', '✅ 数据库 · 修复连接池超时'],
  ]);
  config.appendEventLog({ agent: 'codex', sessionId: 'edited', event: 'manual', action: 'rename', ok: true, title: names.get('edited') });
  const initial = await scan();
  assert.deepEqual(initial.items.map(row => row.sessionId), ['legacy', 'same']);
  const duplicate = await scan();
  assert.equal(model.calls, 0);
  const preview = await api('outdated', { scanId: initial.scanId, action: 'preview' });
  assert.equal(model.calls, 2);
  assert.equal(names.get('legacy'), '✅ 旧版会话标题');
  await api('outdated', { scanId: initial.scanId, action: 'apply' }, 409);
  await api('outdated', { scanId: duplicate.scanId, action: 'preview' }, 409);
  await api('outdated', { scanId: duplicate.scanId, action: 'apply' }, 409);
  const result = await api('apply-preview', { previewId: preview.previewId, indices: [0] });
  assert.equal(result.succeeded, 1);
  assert.equal(model.calls, 2);
  assert.equal(names.get('legacy'), '✅ 数据库 • 修复连接池超时');
  const remaining = await scan();
  assert.equal(remaining.total, 1);
  assert.equal(remaining.items[0].newTitle, preview.items[1].newTitle);
  await api('outdated', { scanId: remaining.scanId, action: 'apply' }, 409);
  const update = await api('apply-preview', { previewId: remaining.previewId, indices: [0] });
  assert.equal(update.succeeded, 1);
  assert.equal(model.calls, 2);
  assert.equal((await scan()).total, 0);
  assert.equal((await api('restore', { snapshotId: update.snapshotId })).restored, 1);
  assert.equal((await scan()).total, 1);
  assert.equal((await api('restore', { snapshotId: result.snapshotId })).restored, 1);
  names.set('legacy', '✅ 我重新命名了');
  const changed = await scan();
  assert.equal(changed.total, 1);
  names.set('same', '保留手动改名');
  assert.equal(changed.items[0].stale, true);
  await api('outdated', { scanId: changed.scanId, action: 'apply' }, 409);
  assert.equal(model.calls, 2);
  assert.equal(names.get('same'), '保留手动改名');
  assert.equal(names.get('edited'), '✅ 手写标题');
});

test('outdated scans merge pending and failed items, retry only failures and restore selectable previews', async context => {
  const { names, model, scan } = mockOutdated(context, [['first', '✅ 早期会话'], ['later', '✅ 新增会话']]);
  const addedTitle = names.get('later');
  names.delete('later');
  const initial = await scan();
  assert.equal(initial.items[0].pending, true);
  assert.equal(model.calls, 0);
  model.fail = true;
  const failed = await api('outdated', { scanId: initial.scanId, action: 'preview' });
  assert.equal(model.calls, 1);
  assert.equal(failed.items[0].ok, false);
  assert.match(failed.items[0].error, /503/);

  names.set('later', addedTitle);
  model.fail = false;
  const mixed = await scan();
  assert.equal(model.calls, 1);
  assert.equal(mixed.items.find(row => row.sessionId === 'first').ok, false);
  assert.equal(mixed.items.find(row => row.sessionId === 'later').pending, true);
  await api('outdated', { scanId: mixed.scanId, action: 'preview' });
  const retryable = await scan();
  assert.equal(model.calls, 2);
  assert.equal(retryable.items.find(row => row.sessionId === 'first').ok, false);
  const candidate = retryable.items.find(row => row.sessionId === 'later');
  assert.equal(candidate.ok, true);
  assert.ok(candidate.newTitle);
  await api('outdated', { scanId: retryable.scanId, action: 'retry' });
  const ready = await scan();
  assert.equal(model.calls, 3);
  assert.ok(ready.items.every(row => row.ok && row.newTitle && !row.skipped));
  assert.ok(ready.previewId);
  const selected = ready.items.findIndex(row => row.sessionId === 'later');
  const applied = await api('apply-preview', { previewId: ready.previewId, indices: [selected] });
  assert.equal(applied.succeeded, 1);
  assert.equal(names.get('later'), candidate.newTitle);
  assert.equal(names.get('first'), '✅ 早期会话');
  const remaining = await scan();
  assert.deepEqual(remaining.items.map(row => row.sessionId), ['first']);
  assert.ok(remaining.previewId);
  assert.equal((await api('apply-preview', { previewId: remaining.previewId, indices: [0] })).succeeded, 1);
  assert.equal((await scan()).total, 0);
  assert.equal(model.calls, 3);
});

test('outdated regeneration retains a successful preview on failure only while its rules still match', async context => {
  const { names, model, scan } = mockOutdated(context, [['rules', '✅ 规则调整前的会话']]);
  const original = await api('outdated', { scanId: (await scan()).scanId, action: 'preview' });
  assert.ok(original.items[0].newTitle);
  assert.equal(model.calls, 1);
  model.fail = true;
  await api('outdated', { scanId: (await scan()).scanId, action: 'regenerate' });
  const retained = await scan();
  assert.equal(model.calls, 2);
  assert.equal(retained.items[0].ok, true);
  assert.equal(retained.items[0].newTitle, original.items[0].newTitle);
  assert.match(retained.items[0].lastError, /503/);
  assert.ok(retained.previewId);

  await api('config', { llm: { customInstruction: '保留项目代号' } });
  await api('apply-preview', { previewId: retained.previewId, indices: [0] }, 409);
  const stale = await scan();
  assert.equal(stale.items[0].stale, true);
  assert.equal(stale.items[0].skipped, true);
  assert.equal(model.calls, 2);
  const failed = await api('outdated', { scanId: stale.scanId, action: 'regenerate' });
  assert.equal(model.calls, 3);
  assert.equal(failed.items[0].ok, false);
  assert.match(failed.items[0].error, /503/);
  assert.ok(!failed.previewId);
  assert.equal((await scan()).items[0].ok, false);
  await api('config', { llm: { customInstruction: '' } });
  const recovered = await scan();
  assert.equal(recovered.items[0].newTitle, original.items[0].newTitle);
  assert.ok(recovered.previewId);
  assert.equal(model.calls, 3);
  assert.equal(names.get('rules'), '✅ 规则调整前的会话');
});

test('one skipped session does not block retrying other failures in the same preview', async context => {
  const { model, scan } = mockOutdated(context, [['missing', '✅ 无正文'], ['retry', '✅ 等待重试']]);
  const read = ADAPTERS.codex.readContext;
  ADAPTERS.codex.readContext = async id => id === 'missing' ? { ...await read(id), userMessages: [] } : read(id);
  model.fail = true;
  const mixed = await api('outdated', { scanId: (await scan()).scanId, action: 'preview' });
  assert.equal(mixed.items.filter(item => item.skipped).length, 1);
  assert.equal(mixed.items.filter(item => !item.ok).length, 1);
  assert.equal(model.calls, 1);
  model.fail = false;
  const retried = await api('outdated', { scanId: mixed.scanId, action: 'retry' });
  assert.equal(retried.items.find(item => item.sessionId === 'retry').ok, true);
  assert.ok(retried.previewId);
  assert.equal(model.calls, 2);
});

test('saved previews reflow for length and marker changes without extra model calls or loss on a failed retry', async context => {
  const { names, model, scan } = mockOutdated(context, [['reflow', '✅ 旧标题']]);
  await api('config', { titleLength: 'standard', prefixStyle: 'emoji', llm: { maxTitleChars: 60 } });
  const initial = await api('outdated', { scanId: (await scan()).scanId, action: 'preview' });
  const original = initial.items[0];
  assert.equal(original.newTitle, '✅ 数据库 • 修复连接池超时');
  await api('config', { titleLength: 'detailed', prefixPosition: 'suffix' });
  const detailed = (await scan()).items[0];
  assert.equal(detailed.newTitle, '数据库 • 排查超时并优化断线重连 ✅');
  assert.equal(detailed.candidateId, original.candidateId);
  await api('config', { llm: { maxTitleChars: 11 } });
  assert.equal((await scan()).items[0].newTitle, '数据库 • 查超时 ✅');
  await api('config', { llm: { maxTitleChars: 8 } });
  const tooSmall = await scan();
  assert.equal(tooSmall.previewId, null);
  assert.match(tooSmall.items[0].error, /上限/);
  assert.equal(model.calls, 1);
  model.fail = true;
  await api('outdated', { scanId: tooSmall.scanId, action: 'retry' });
  await api('config', { titleLength: 'standard', prefixPosition: 'prefix', llm: { maxTitleChars: 60 } });
  const restored = (await scan()).items[0];
  assert.equal(restored.newTitle, original.newTitle);
  assert.equal(restored.candidateId, original.candidateId);
  assert.match(restored.lastError, /503/);
  assert.equal(model.calls, 2);
  assert.equal(names.get('reflow'), '✅ 旧标题');
});

test('v1 cached success and failure survive a default-limit migration only under the same writing preferences', async context => {
  const { model, scan } = mockOutdated(context, [['v1', '✅ 历史标题']]);
  const { openTitlePreviews, writable } = await import('../src/web-previews.mjs');
  const configPatch = { titleLength: 'standard', prefixStyle: 'emoji', llm: { maxTitleChars: 60, model: 'mock-model', language: 'zh-CN', customInstruction: '' } };
  await api('config', configPatch);
  const [row] = (await scan()).items;
  const file = path.join(config.RUNTIME_DIR, 'title-previews.json');
  const previous = fs.existsSync(file) && fs.readFileSync(file);
  context.after(() => { if (previous) fs.writeFileSync(file, previous); else fs.unlinkSync(file); });
  const rule = limit => createHash('sha256').update(JSON.stringify([1, 'keywords', 'zh-CN', 'mock-model', limit, ''])).digest('hex');
  const common = { agent: 'codex', sessionId: row.sessionId, eventId: row.eventId, oldTitle: row.oldTitle };
  const success = { ...common, candidateId: 'accepted', ok: true, titleRule: rule(22), source: 'llm', status: 'done',
    titles: { standard: '数据库 · 修复连接池超时' }, newTitle: '✅ 数据库 · 修复连接池超时', coreTitle: '数据库 · 修复连接池超时' };
  const failure = { ...common, candidateId: 'failed', ok: false, titleRule: rule(28), error: '旧版错误' };
  config.atomicWriteJson(file, { version: 1, items: [success], history: [{ id: 'old', items: [failure] }] });
  const contents = fs.readFileSync(file);
  const drafts = openTitlePreviews();
  const current = drafts.view([row]).items[0];
  assert.ok(writable(current));
  assert.equal(current.titleRule, row.titleRule);
  assert.equal(current.newTitle, '✅ 数据库 • 修复连接池超时');
  assert.equal(drafts.view([row], 'old').items[0].ok, false);
  assert.equal(drafts.view([{ ...row, eventId: 'changed' }]).items[0].stale, true);
  await api('config', { llm: { language: 'en' } });
  assert.equal(drafts.view([row]).items[0].stale, true);
  assert.deepEqual(fs.readFileSync(file), contents);
  assert.equal(model.calls, 0);
});

test('outdated apply still generates and writes a fresh list without a preview', async context => {
  const { names, model, scan } = mockOutdated(context, [['fresh', '✅ 待更新会话']]);
  const result = await api('outdated', { scanId: (await scan()).scanId, action: 'apply' });
  assert.equal(result.succeeded, 1);
  assert.equal(names.get('fresh'), '✅ 数据库 • 修复连接池超时');
  assert.equal((await scan()).total, 0);
  assert.equal(model.calls, 1);
});

test('outdated apply never generates pending rows beside cached previews and preserves late manual edits', async context => {
  const { names, model, scan } = mockOutdated(context, [
    ['cached', '✅ 旧会话'], ['manual', '✅ 自动原标题'], ['pending', '✅ 新会话'],
  ]);
  names.delete('pending');
  await api('outdated', { scanId: (await scan()).scanId, action: 'preview' });
  assert.equal(model.calls, 2);
  names.set('pending', '✅ 新会话');
  const mixed = await scan();
  assert.equal(mixed.items.find(row => row.sessionId === 'pending').pending, true);
  names.set('manual', '我刚改的名字');
  await api('outdated', { scanId: mixed.scanId, action: 'apply' }, 409);
  const applied = await api('apply-preview', { previewId: mixed.previewId, indices: [0, 1] });
  assert.equal(applied.succeeded, 1);
  assert.equal(names.get('cached'), '✅ 数据库 • 修复连接池超时');
  assert.equal(names.get('manual'), '我刚改的名字');
  assert.equal(names.get('pending'), '✅ 新会话');
  assert.deepEqual((await scan()).items.map(row => row.sessionId), ['pending']);
  assert.equal(model.calls, 2);
});

test('project alias previews validate rules and fall back to the original when an alias is too long', async context => {
  const original = config.loadConfig();
  context.after(() => config.saveConfig(original));
  const settings = config.defaultConfig();
  settings.titleStyle = 'keywords';
  const aliases = [{ project: '数据库', alias: 'DB' }, { project: 'F:/AI/atlas', alias: '商城' }];
  const preview = projectAliases => api('style-preview', { config: { ...settings, projectAliases }, agent: 'all' });
  const valid = await preview(aliases);
  assert.match(valid.rows[0].title, /DB • 修复连接池超时/);
  assert.match(valid.aliasExamples[1], /商城 • 修复连接池超时/);
  assert.match((await preview([...aliases, { project: 'f:\\ai\\ATLAS', alias: '重复' }])).aliasError, /重复/);
  assert.match((await preview([{ project: './app', alias: '示例' }])).aliasError, /绝对目录/);
  settings.llm.maxTitleChars = 18;
  assert.equal((await preview([{ project: '数据库', alias: '字'.repeat(24) }])).rows[0].title, (await preview([])).rows[0].title);
  assert.deepEqual(config.loadConfig(), original);
  assert.deepEqual((await api('config', { projectAliases: aliases })).config.projectAliases, aliases);
  assert.deepEqual((await api('config', { projectAliases: [] })).config.projectAliases, []);
});

test('preferences need opt-in and three manual renames, and clearing statistics leaves history and settings intact', async context => {
  const ids = ['prefs-off', 'prefs-one', 'prefs-two', 'prefs-three'];
  const { model } = mockOutdated(context, ids.map(id => [id, '✅ 研究部署和配置自动同步工具的详细过程']));
  const rename = sessionId => api('sessions/rename', { agent: 'codex', sessionId, title: '修复同步' });
  await api('config', { learnPreferences: false, titleLength: 'standard', titleStyle: 'topic' });
  assert.ok((await rename(ids[0])).ok);
  assert.equal((await api('preferences')).stats.samples, 0);
  const enabled = await api('config', { learnPreferences: true });
  for (const id of ids.slice(1, 3)) assert.ok((await rename(id)).ok);
  assert.deepEqual((await api('preferences')).suggestions, []);
  assert.ok((await rename(ids[3])).ok);
  const result = await api('preferences');
  assert.equal(result.stats.samples, 3);
  assert.deepEqual(result.suggestions.map(item => item.value), ['short', 'action']);
  const history = config.listTitleHistory('codex', ids[3]);
  assert.equal(history[0].coreTitle, '修复同步');
  await api('preferences/clear', {}, 400);
  assert.deepEqual(await api('preferences'), result);
  await api('preferences/clear', { confirm: true, value: 'other' }, 409);
  const remaining = await api('preferences/clear', { confirm: true, value: 'short' });
  assert.deepEqual(remaining.suggestions.map(item => item.value), ['action']);
  assert.equal(remaining.stats.samples, 3);
  assert.equal(remaining.stats.shorter, 0);
  assert.equal(remaining.stats.action, 3);
  assert.equal((await api('preferences/clear', { confirm: true })).stats.samples, 0);
  assert.deepEqual((await api('preferences')).suggestions, []);
  assert.deepEqual(config.listTitleHistory('codex', ids[3]), history);
  assert.deepEqual(await api('config'), enabled);
  assert.equal(model.calls, 0);
});
