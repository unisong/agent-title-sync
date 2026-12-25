import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

const temporary = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(temporary, 'ats-pi-'));
const previous = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  CODEX_HOME: process.env.CODEX_HOME,
  NEBIUS_API_KEY: process.env.NEBIUS_API_KEY,
};
Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex') });
delete process.env.NEBIUS_API_KEY;

const config = await import('../src/config.mjs');
const { summarizeTitleAndState } = await import('../src/llm.mjs');
const { startWebUi } = await import('../src/web-ui.mjs');
const { mountWebI18n } = await import('../src/web-i18n.mjs');
config.saveConfig({ ui: { idleShutdownMinutes: 0 }, agents: { codex: { reconcile: false } } });
const { url, server } = await startWebUi({ port: '0', openBrowser: false, idleCheckIntervalMs: 10 });

test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test('PROVIDER_PRESETS and resolveProviderPreset cover nebius, ollama, deepseek and openrouter', () => {
  for (const key of ['nebius', 'ollama', 'deepseek', 'openrouter']) {
    const preset = config.resolveProviderPreset(key.toUpperCase());
    assert.equal(preset.id, key);
    assert.ok(preset.baseUrl.startsWith('http'));
    assert.ok(preset.model.length > 0);
  }
  assert.equal(config.PROVIDER_PRESETS.nebius.baseUrl, 'https://api.tokenfactory.nebius.com/v1');
  assert.throws(() => config.resolveProviderPreset('unknown-provider'), /无效的接口预设/);
});

test('llm.mjs falls back to NEBIUS_API_KEY only for Nebius endpoints and ignores unrelated hosts', async context => {
  process.env.NEBIUS_API_KEY = 'nebius-env-secret';
  context.after(() => { delete process.env.NEBIUS_API_KEY; });
  const seen = [];
  const originalFetch = globalThis.fetch;
  context.mock.method(globalThis, 'fetch', async (request, options) => {
    const target = String(request);
    if (target.startsWith(url + '/')) return originalFetch(request, options);
    seen.push({ target, auth: options.headers.Authorization || '' });
    return Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            keepTitle: false,
            state: 'done',
            titles: { short: '修复测试', standard: '修复连接池测试', detailed: '修复连接池超时测试' },
          }),
        },
      }],
    });
  });

  await summarizeTitleAndState(
    { userMessages: ['修复连接池测试'], assistantMessage: '已完成。' },
    { llm: { enabled: true, baseUrl: 'https://api.tokenfactory.nebius.com/v1', model: 'meta-llama/Meta-Llama-3.3-70B-Instruct', apiKey: '' } },
  );
  await summarizeTitleAndState(
    { userMessages: ['修复连接池测试'], assistantMessage: '已完成。' },
    { llm: { enabled: true, baseUrl: 'https://mock.invalid/v1', model: 'mock', apiKey: '' } },
  );

  assert.equal(seen[0].auth, 'Bearer nebius-env-secret');
  assert.equal(seen[1].auth, '');
});

test('CLI config --preset nebius and --api-key update isolated config without leaking apiKey', () => {
  const cliHome = fs.mkdtempSync(path.join(temporary, 'ats-cli-'));
  try {
    const env = { ...process.env, HOME: cliHome, USERPROFILE: cliHome };
    const out = execFileSync(
      process.execPath,
      ['--no-warnings', path.join(config.PROJECT_ROOT, 'bin', 'agent-title-sync.mjs'), 'config', '--preset', 'nebius', '--api-key', 'cli-secret-123'],
      { env, encoding: 'utf8' },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.llm.baseUrl, config.PROVIDER_PRESETS.nebius.baseUrl);
    assert.equal(parsed.llm.model, config.PROVIDER_PRESETS.nebius.model);
    assert.equal(Object.hasOwn(parsed.llm, 'apiKey'), false);
    const stored = JSON.parse(fs.readFileSync(path.join(cliHome, '.agent-title-sync', 'config.json'), 'utf8'));
    assert.equal(stored.llm.apiKey, 'cli-secret-123');
  } finally {
    fs.rmSync(cliHome, { recursive: true, force: true });
  }
});

test('Web UI exposes unique #langToggle, #cfgApiKey, #providerPresets and preserves write-only apiKey', async () => {
  const html = await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text();
  const ids = [...html.split('<script>')[0].matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), []);
  for (const required of ['langToggle', 'cfgApiKey', 'providerPresets']) {
    assert.ok(ids.includes(required), `Missing required id="${required}"`);
  }
  assert.equal(html.match(/<script>/g)?.length, 1);
  assert.doesNotThrow(() => new vm.Script(html.match(/<script>([\s\S]+?)<\/script>/)[1]));
  assert.doesNotThrow(() => new vm.Script(`(${mountWebI18n})`));

  const setResp = await (await fetch(url + '/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ llm: { apiKey: 'web-secret-xyz' } }),
    signal: AbortSignal.timeout(5000),
  })).json();
  assert.equal(Object.hasOwn(setResp.config.llm, 'apiKey'), false);
  assert.equal(config.loadConfig().llm.apiKey, 'web-secret-xyz');

  const keepResp = await (await fetch(url + '/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ llm: { language: 'en' } }),
    signal: AbortSignal.timeout(5000),
  })).json();
  assert.equal(keepResp.config.llm.language, 'en');
  assert.equal(Object.hasOwn(keepResp.config.llm, 'apiKey'), false);
  assert.equal(config.loadConfig().llm.apiKey, 'web-secret-xyz');
});

test('English console translates native dialogs and status notices without translating session titles', () => {
  const userTitle = '标题受保护 · 正文已锁定';
  const protectedTitle = { nodeType: 3, nodeValue: userTitle, parentElement: { matches: selector => selector === '#protectedList > div > span' } };
  const notice = { nodeType: 3, nodeValue: userTitle };
  let toggleLanguage;
  const toggle = { addEventListener(event, listener) { toggleLanguage = listener; }, setAttribute() {} };
  const document = {
    title: 'Agent Title Sync · 本地管理台',
    body: { nodeType: 1, matches: () => false, hasAttribute: () => false },
    getElementById: id => id === 'langToggle' ? toggle : null,
    createTreeWalker() {
      const nodes = [protectedTitle, notice];
      return { nextNode: () => nodes.shift() };
    },
  };
  const translate = vm.runInNewContext(`(${mountWebI18n})()`, {
    document, location: { search: '?lang=en' }, URLSearchParams, localStorage: { setItem() {} },
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
  });
  assert.equal(protectedTitle.nodeValue, userTitle);
  assert.equal(notice.nodeValue, 'Title protected · Title text locked');
  assert.match(translate('只为勾选的标题生成建议，不写入。将调用摘要模型处理 3 条会话，可能产生费用。确认继续？'), /3 sessions\. Charges may apply/);
  assert.equal(translate('确认采用已勾选的 2 条标题？不调用模型，写入前会保存快照。'), 'Apply the selected titles (2)? No model calls will be made. A snapshot will be saved before writing.');
  assert.equal(translate('卸载所有客户端的标题同步钩子？'), 'Uninstall title sync hooks for all clients?');
  assert.equal(translate('还原这次写入前的标题？已锁定或另有修改的会话可能被跳过。'), 'Restore the titles from before this write? Locked or modified sessions may be skipped.');
  assert.equal(translate('删除「表达详略 · 简洁」这项偏好统计？其他统计、标题和设置都会保留。'), 'Delete preference statistics for “Detail level · Short”? Other statistics, titles and settings will be kept.');
  assert.equal(translate('写入失败：标题、会话或保护状态已改变，请刷新后重试'), 'Write failed: The title, session or lock has changed. Refresh and try again.');
  assert.equal(translate('标题受保护 · 正文已锁定'), 'Title protected · Title text locked');
  for (const reason of ['正文已锁定', '手动命名', '外部改名', '标题来源未知', '完全锁定', '正在核实来源']) {
    assert.doesNotMatch(translate(reason), /[\u4e00-\u9fff]/);
  }
  assert.equal(translate('AI 重算'), 'Regenerate with AI');
  assert.equal(translate('状态已切换：' + userTitle), 'Status changed: ' + userTitle);
  assert.equal(translate('失败：' + userTitle), 'Failed: ' + userTitle);
  toggleLanguage();
  assert.equal(translate('AI 重算'), 'AI 重算');
  assert.equal(notice.nodeValue, userTitle);
  assert.equal(protectedTitle.nodeValue, userTitle);
});

test('site/ live playground assets exist, parse cleanly as ES modules, and satisfy archive path rules', async () => {
  const siteDir = path.join(config.PROJECT_ROOT, 'site');
  const expected = ['index.html', 'styles.css', 'app.mjs', 'scenarios.mjs'];
  for (const file of expected) {
    assert.ok(fs.existsSync(path.join(siteDir, file)), `Missing site/${file}`);
  }
  const files = fs.readdirSync(siteDir);
  assert.ok(files.length > 0);
  for (const name of files) {
    const rel = `site/${name}`;
    assert.ok(rel.length <= 240 && /^[A-Za-z0-9_.-]+$/.test(name) && !name.endsWith('.'), `Invalid archive path ${rel}`);
  }
  const scenarios = await import('../site/scenarios.mjs');
  assert.equal(scenarios.HERO_SESSIONS.length, 8);
  assert.equal(scenarios.SCENARIOS.length, 4);
  assert.equal(scenarios.PROVIDER_CONFIGS.nebius.baseUrl, 'https://api.tokenfactory.nebius.com/v1');
  const app = await import('../site/app.mjs');

  // Verify site/index.html has unique IDs and every data-i18n key exists in both en and zh.
  const siteHtml = fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8');
  const siteIds = [...siteHtml.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(siteIds.filter((id, i) => siteIds.indexOf(id) !== i), []);
  for (const m of siteHtml.matchAll(/data-i18n(?:-placeholder)?="([^"]+)"/g)) {
    assert.ok(scenarios.COPY.en[m[1]], `Missing COPY.en.${m[1]}`);
    assert.ok(scenarios.COPY.zh[m[1]], `Missing COPY.zh.${m[1]}`);
  }

  // Verify batch title cleaner (v2 playground feature) and accurate before/after counts.
  const sampleEn = app.cleanBatchTitles(scenarios.SAMPLE_BATCH_TITLES.en.join('\n'), { uiLang: 'en' });
  assert.equal(sampleEn.total, scenarios.SAMPLE_BATCH_TITLES.en.length);
  assert.equal(sampleEn.changed + sampleEn.unchanged, sampleEn.total);
  assert.equal(sampleEn.unchanged, 2);
  assert.equal(sampleEn.changed, 6);
  assert.equal(sampleEn.items[0].after, '❌ Database • ECONNREFUSED 127.0.0.1:5432');
  assert.equal(sampleEn.items[0].changed, true);
  assert.match(sampleEn.items[1].after, /^Auth • Refactor our OAuth2 PKCE/);
  assert.equal(sampleEn.items[4].after, 'Session • Needs first-turn summary');
  assert.match(sampleEn.items[5].after, /^📋 Tests • /);
  assert.equal(sampleEn.items[6].changed, false);
  assert.equal(sampleEn.items[7].changed, false);

  const sampleZh = app.cleanBatchTitles(scenarios.SAMPLE_BATCH_TITLES.zh.join('\n'), { uiLang: 'zh' });
  assert.equal(sampleZh.total, scenarios.SAMPLE_BATCH_TITLES.zh.length);
  assert.equal(sampleZh.changed, 6);
  assert.equal(sampleZh.unchanged, 2);

  // Blank lines ignored; statusHints toggle respected; concise clean titles kept.
  const custom = app.cleanBatchTitles('\n  Fix login timeout  \n\nError: boom at app.js:12:3\n', { statusHints: false });
  assert.equal(custom.total, 2);
  assert.equal(custom.unchanged, 1);
  assert.equal(custom.changed, 1);
  assert.equal(custom.pctChanged, 50);
  assert.equal(custom.items[0].after, 'Fix login timeout');
  assert.equal(custom.items[1].after, 'Fix • Boom');
});
