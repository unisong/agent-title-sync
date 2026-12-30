import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { defaultConfig, forAgent, SUPPORTED_AGENTS } from '../src/config.mjs';
import { compatiblePreviewRule, summarizeTitleAndState, testLlmConnection, titleRuleId } from '../src/llm.mjs';
import { describeSession, toolPhase } from '../src/progress.mjs';
import {
  composeTitle, extractFallbackCoreTitle, heuristicInferFinalState, isGreeting, needsRetitle, runningTitle,
  countGraphemes, isKeywordTitle, normalizeKeywordTitles, parseKeywordTitle, parseTitlePrefix, resolveTitleProtection, sanitizeCoreTitle, selectDisplayTitle, selectTitle, sidebarColumns, statusDetail, titleBudget,
} from '../src/title-utils.mjs';

const titles = { short: '连接池排查', standard: '排查数据库连接池超时', detailed: '修复数据库连接池超时并优化自动重连策略' };
const keywordReply = {
  keyword: '数据库', keepTitle: false, state: 'done',
  summaries: { short: '查超时', standard: '修复连接池超时', detailed: '排查连接池超时并优化断线重连' },
};
const keywordTitles = { short: '数据库 • 查超时', standard: '数据库 • 修复连接池超时', detailed: '数据库 • 排查连接池超时并优化断线重连' };
const conversation = { userMessages: ['排查数据库连接池超时'], assistantMessage: '已完成。', eventHint: 'stop' };
const gateway = { enabled: true, baseUrl: 'https://mock.invalid', model: 'mock' };
const completion = result => Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });

test('only real commands and valid plans produce stages and counts, and markers give way before text', () => {
  for (const command of ['git push --dry-run', 'git push -n origin main', 'echo "example; git push origin main"', 'catastrophe']) {
    assert.equal(toolPhase('exec_command', command), '');
  }
  assert.equal(toolPhase('exec_command', 'npm run build && node --test'), 'test');
  assert.equal(toolPhase('exec_command', 'git status; git push origin main'), 'publish');
  const scoped = forAgent({ ...defaultConfig(), progressMode: 'detailed' }, 'codex');
  const progress = { phase: 'edit', completed: 2, total: 5 };
  const core = '标题 · 保留  原文！';
  const stage = `🔧 修改中 ${core}`;
  assert.equal(runningTitle(core, scoped, progress), `🔧 修改中 2/5 ${core}`);
  assert.equal(runningTitle(core, scoped, { ...progress, total: 1 }), stage);
  assert.equal(runningTitle(core, scoped, progress, Buffer.byteLength(stage)), stage);
  scoped.llm.maxTitleChars = countGraphemes(stage) - 1;
  assert.equal(runningTitle(core, scoped, progress), `⏳ ${core}`);
  assert.equal(runningTitle(core, scoped, progress, Buffer.byteLength(core) - 1), '');
  scoped.llm.maxTitleChars = 60;
  scoped.prefixPosition = 'suffix';
  assert.equal(runningTitle(core, scoped, progress), `${core} 🔧 修改中 2/5`);
  scoped.prefixPosition = 'prefix';
  assert.equal(runningTitle('🔍 HDMI项目 • 设计 MCU 与 GSV9001 烧录即带版本号方案', scoped, { phase: 'investigate' }),
    '⏳ 🔍 HDMI项目 • 设计 MCU 与 GSV9001 烧录即带版本号方案');
});

test('stalls require current idle evidence and explicit waits take precedence without changing stored state', () => {
  const now = Date.now();
  const at = now - 32 * 60000;
  const record = { status: 'running', turnId: 'one', lastHookAt: at };
  const current = { event: 'start', at, turnId: 'one', progress: { activityAt: at, inFlight: false } };
  const describe = (activity, row, stallMinutes = 30) => describeSession({ status: 'running', ...row }, record, activity, { stallMinutes }, now);
  assert.equal(describe(current).attention, 'stalled');
  for (const activity of [undefined, { ...current, event: 'stop' }, { ...current, turnId: 'old' },
    { ...current, progress: { inFlight: false } }, { ...current, progress: { activityAt: at, inFlight: true } },
    { ...current, progress: { activityAt: now - 1000, inFlight: false } }]) assert.equal(describe(activity).attention, undefined);
  for (const row of [{ fullyLocked: true }, { offline: true }, { internal: true }, { runState: 'RUN_STATE_RUNNING' }]) {
    assert.equal(describe(current, row).attention, undefined);
  }
  assert.equal(describe(current, {}, 0).attention, undefined);
  const waiting = describe({ ...current, progress: { ...current.progress, waiting: 'permission' } });
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.attention, 'permission');
  assert.equal(record.status, 'running');
});

test('one model call produces three selectable titles and uses the configured writing style', async context => {
  const calls = [];
  context.mock.method(globalThis, 'fetch', async (url, request) => {
    calls.push(JSON.parse(request.body).messages[0].content);
    return completion(calls.at(-1).includes('"summaries"') ? keywordReply : { titles, state: 'done', keepTitle: false });
  });
  const styles = ['topic', 'action', 'question', 'result', 'natural', 'keywords', 'project'];
  for (const titleStyle of styles) {
    const config = { llm: gateway, titleLength: 'short', titleStyle };
    const result = await summarizeTitleAndState(conversation, config);
    const candidates = titleStyle === 'keywords' ? keywordTitles : titles;
    assert.equal(result.title, candidates.short);
    assert.deepEqual(result.titles, candidates);
    for (const [titleLength, expected] of Object.entries(candidates)) {
      assert.equal(selectTitle(result.titles, { ...config, titleLength }), expected);
    }
  }
  assert.equal(calls.length, styles.length);
  assert.equal(new Set(calls).size, styles.length);
});

test('short summaries adapt to each client sidebar without shortening project names', async context => {
  const settings = { ...defaultConfig(), titleStyle: 'keywords', titleLength: 'short', progressMode: 'stage', llm: { ...gateway, language: 'zh-CN' } };
  assert.equal(sidebarColumns('ABC中👩‍💻'), 7);
  const keyword = 'PostgreSQL-Cluster';
  const summary = '排查连接池频繁超时';
  const long = keyword + ' • ' + summary;
  const short = keyword + ' • 查超时';
  const reply = { ...keywordReply, keyword, summaries: { short: summary, standard: summary + '问题', detailed: summary + '并修复重连' } };
  const calls = [];
  context.mock.method(globalThis, 'fetch', async (url, request) => {
    calls.push(JSON.parse(request.body).messages);
    return calls.length === 2 ? completion({ short: '查超时' }) : completion(reply);
  });
  const legacyRule = createHash('sha256').update(JSON.stringify([2, 'keywords', 'zh-CN', gateway.model, 60, ''])).digest('hex');
  for (const agent of SUPPORTED_AGENTS) {
    calls.length = 0;
    const scoped = forAgent(settings, agent);
    const budget = titleBudget(scoped, agent, 'running');
    assert.equal(budget.chars, 58);
    assert.equal(budget.sidebarColumns < titleBudget(scoped, agent, 'done').sidebarColumns, ['codex', 'claude', 'dsh'].includes(agent));
    const result = await summarizeTitleAndState({ ...conversation, titleBudget: budget }, scoped);
    assert.equal(result.title, short, agent);
    assert.equal(result.titles.short, short);
    assert.equal(result.titles.standard, keyword + ' • ' + reply.summaries.standard);
    assert.equal(result.titles.detailed, keyword + ' • ' + reply.summaries.detailed);
    assert.match(calls[0][1].content, /侧栏优先显示主任务/);
    assert.deepEqual(JSON.parse(calls[1][1].content), { keyword, summary });
    assert.equal(selectTitle({ short: long, standard: short }, scoped), short);
    assert.equal(selectTitle({ short: long, standard: '其他 • 短' }, scoped), long);
    assert.equal(runningTitle(long, scoped, { phase: 'edit' }), '⏳ ' + long);
    assert.equal(runningTitle(short, scoped, { phase: 'edit' }), '🔧 修改中 ' + short);
    const standard = forAgent({ ...settings, agents: { ...settings.agents, [agent]: { titleLength: 'standard' } } }, agent);
    const other = await summarizeTitleAndState({ ...conversation, titleBudget: budget }, standard);
    assert.equal(other.title, result.titles.standard);
    assert.equal(calls.length, 3);
    const legacy = { titleLimit: 60, titleRule: legacyRule };
    assert.equal(compatiblePreviewRule(legacy, scoped), false);
    assert.equal(compatiblePreviewRule(legacy, standard), true);
    assert.equal(titleRuleId(scoped), titleRuleId(standard));
  }
  const codex = forAgent(settings, 'codex');
  const budget = titleBudget(codex, 'codex', 'running');
  const keep = { ...reply, keepTitle: true, summaries: { ...reply.summaries, short: '查超时' } };
  globalThis.fetch.mock.mockImplementation(async () => completion(keep));
  const refresh = currentTitle => summarizeTitleAndState({ ...conversation, titleBudget: budget, currentTitle }, codex);
  assert.equal((await refresh(long)).title, short);
  assert.equal((await refresh(short)).keepTitle, true);
  assert.equal((await refresh('另一项目 • ' + summary)).keepTitle, true);
});

test('DSH keeps a fitting short title when fewer columns would cost more UTF-8 bytes', async context => {
  const scoped = forAgent({ ...defaultConfig(), titleStyle: 'keywords', titleLength: 'short', llm: gateway }, 'dsh');
  const original = 'Atlas • Resolve timeout';
  const bytes = Buffer.byteLength('⏸️ ' + original);
  const budget = titleBudget(scoped, 'dsh', 'waiting', bytes);
  const input = { ...conversation, titleBudget: budget };
  const reply = { ...keywordReply, keyword: 'Atlas', summaries: { short: 'Resolve timeout', standard: '修复连接池超时' } };
  const replies = [reply, { short: '修复连接超时' }];
  const mock = context.mock.method(globalThis, 'fetch', async () => completion(replies.shift()));
  const result = await summarizeTitleAndState(input, scoped);
  assert.equal(mock.mock.callCount(), 2);
  assert.equal(result.title, original);
  assert.equal(result.titles.short, original);
  assert.equal(selectDisplayTitle(result.titles, scoped, 'waiting', true, bytes), original);
});

test('a failed or unsuitable compression keeps the full candidate and the original status', async context => {
  const codex = forAgent({ ...defaultConfig(), titleStyle: 'keywords', titleLength: 'short', llm: gateway }, 'codex');
  const input = { ...conversation, assistantMessage: '更新了本机配置。', titleBudget: titleBudget(codex, 'codex', 'done') };
  const summary = '修复本机下载故障并验证驱动';
  const response = { ...keywordReply, keyword: 'NVIDIA App', summaries: { short: summary }, state: 'waiting' };
  const replies = [new Response('', { status: 503 }), completion({ short: '其他 • 错误' }), completion({ short: '修复下…' })]
    .flatMap(reply => [completion(response), reply]);
  const mock = context.mock.method(globalThis, 'fetch', async () => replies.shift());
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await summarizeTitleAndState(input, codex);
    assert.equal(result.title, 'NVIDIA App • ' + summary);
    assert.equal(result.state, 'waiting');
    assert.equal(result.source, 'llm');
  }
  assert.equal(mock.mock.callCount(), 6);
});

test('keywords keep the full product name and select another whole summary only when the global limit is exceeded', async context => {
  const summaries = { ...keywordReply.summaries, standard: '修复 PostgreSQL-Cluster 超时' };
  context.mock.method(globalThis, 'fetch', async () => completion({ ...keywordReply, summaries, keepTitle: true }));
  const result = await summarizeTitleAndState({ ...conversation, currentTitle: titles.standard }, { llm: gateway, titleStyle: 'keywords' });
  assert.equal(result.keepTitle, false);
  assert.equal(result.title, '数据库 • 修复 PostgreSQL-Cluster 超时');
  const limited = { llm: { ...gateway, maxTitleChars: 22 }, titleStyle: 'keywords' };
  assert.equal(selectTitle(result.titles, limited), keywordTitles.short);
  assert.equal((await summarizeTitleAndState(conversation, limited)).title, keywordTitles.short);
});

test('keyword separators use the selected symbol and normalize legacy summaries', async context => {
  context.mock.method(globalThis, 'fetch', async () => completion(keywordReply));
  for (const separator of ['·', '‧', '•', '●', '▪', '›', '│']) {
    const config = { llm: gateway, titleStyle: 'keywords', keywordSeparator: separator };
    const result = await summarizeTitleAndState(conversation, config);
    assert.equal(result.title, `数据库 ${separator} 修复连接池超时`);
    assert.equal(result.titles.detailed, `数据库 ${separator} 排查连接池超时并优化断线重连`);
  }
  assert.deepEqual(parseKeywordTitle('数据库 · 修复连接池超时'), {
    keyword: '数据库', summary: '修复连接池超时', separator: '·',
  });
  assert.deepEqual(parseKeywordTitle('数据库 ▸ 修复连接池超时'), {
    keyword: '数据库', summary: '修复连接池超时', separator: '▸',
  });
  assert.deepEqual(parseKeywordTitle('数据库 ‧ 修复连接池超时'), {
    keyword: '数据库', summary: '修复连接池超时', separator: '‧',
  });
  assert.equal(isKeywordTitle('数据库 │ 修复连接池超时'), true);
  assert.deepEqual(normalizeKeywordTitles({ standard: '数据库 · 修复连接池超时' }, '›'), {
    standard: '数据库 › 修复连接池超时',
  });
});

test('even concise keywords keep long project names when they fit the global limit', async context => {
  const reply = { ...keywordReply, keyword: 'Antigravity',
    summaries: { short: '查故障', standard: '修复标题同步', detailed: '修复中断后的标题同步' } };
  context.mock.method(globalThis, 'fetch', async () => completion(reply));
  const config = { llm: gateway, titleStyle: 'keywords', titleLength: 'standard' };
  const result = await summarizeTitleAndState(conversation, config);
  assert.equal(result.title, 'Antigravity • 修复标题同步');
  assert.equal(selectTitle(result.titles, { ...config, titleLength: 'short' }, '当前标题'), 'Antigravity • 查故障');
  assert.equal((await summarizeTitleAndState(conversation, { ...config, titleLength: 'short' })).schemaOk, true);
  reply.keyword = 'PostgreSQL-Cluster';
  assert.equal((await summarizeTitleAndState(conversation, config)).title, 'PostgreSQL-Cluster • 修复标题同步');
});

test('a bare project name does not turn incidental assistant observations into a task', async context => {
  const reply = { ...keywordReply, keyword: 'lab',
    summaries: { short: '查目录', standard: '确认空目录任务目标', detailed: '检查项目目录结构' } };
  context.mock.method(globalThis, 'fetch', async () => completion(reply));
  const config = { llm: gateway, titleStyle: 'keywords' };
  const input = { userMessages: ['lab'], assistantMessage: '当前目录是空的。' };
  assert.equal((await summarizeTitleAndState(input, config)).title, 'lab • 明确需求');
  input.userMessages.push('请确认空目录任务目标');
  assert.equal((await summarizeTitleAndState(input, config)).title, 'lab • 确认空目录任务目标');
});

test('keywords reuse whole candidates independently of the supplied length and ignore broken siblings', async context => {
  const replies = [
    { ...keywordReply, summaries: { short: '数据库', standard: '修复连接池超时', detailed: null } },
    { ...keywordReply, summaries: { short: '修复连接池超时', standard: '连接池 · 超时' } },
    { ...keywordReply, summaries: { detailed: '数据库·数据库 · 修复连接池超时。' } },
    { keepTitle: false, state: 'done', titles: { standard: '数据库 ·修复连接池超时' } },
    { keepTitle: false, state: 'done', title: '数据库· 修复连接池超时' },
  ];
  context.mock.method(globalThis, 'fetch', async () => completion(replies.shift()));
  while (replies.length) {
    const result = await summarizeTitleAndState(conversation, { llm: gateway, titleStyle: 'keywords' });
    assert.equal(result.title, keywordTitles.standard);
    assert.equal(result.titles.short, keywordTitles.standard);
    assert.equal(result.titles.detailed, keywordTitles.standard);
  }
});

test('keywords reject plain, repeated, ambiguous and multipart candidates without inventing a replacement', async context => {
  const replies = [
    { titles, keepTitle: false, state: 'done' },
    { ...keywordReply, summaries: { short: '数据库' } },
    { ...keywordReply, summaries: { standard: '连接池 · 超时' } },
    { ...keywordReply, summaries: { standard: '数据库 · 连接池 · 超时' } },
    { keepTitle: false, state: 'done', titles: { short: '数据库·查超时', standard: '缓存·查延迟' } },
    { ...keywordReply, keyword: 'PostgreSQL-Cluster-13.15'.repeat(3) },
  ];
  context.mock.method(globalThis, 'fetch', async () => completion(replies.shift()));
  while (replies.length) {
    const result = await summarizeTitleAndState({ ...conversation, currentTitle: titles.standard }, { llm: gateway, titleStyle: 'keywords' });
    assert.equal(result.source, 'fallback-invalid');
    assert.equal(result.schemaOk, false);
    assert.equal(result.title, '');
  }
});

test('keyword diagnostics distinguish truncation, malformed JSON, missing fields, formatting and total length', async context => {
  const cases = [
    [Response.json({ choices: [{ finish_reason: 'length', message: { content: '{' } }] }), /截断/],
    [Response.json({ choices: [{ message: { content: '{' } }] }), /JSON/],
    [completion({ ...keywordReply, keepTitle: null }), /keepTitle/],
    [completion({ ...keywordReply, state: 'unknown' }), /状态/],
    [completion({ ...keywordReply, summaries: {} }), /summaries/],
    [completion({ ...keywordReply, keyword: undefined }), /keyword/],
    [completion({ ...keywordReply, summaries: { short: '数据库 · 连接池 · 重连' } }), /格式/],
    [completion({ ...keywordReply, summaries: { short: '修复连接…' } }), /格式/],
    [completion({ ...keywordReply, summaries: { standard: '⏳ 修复连接池' } }), /格式/],
    [completion({ ...keywordReply, summaries: { short: '配置 PostgreSQL-Cluster-12.34'.repeat(3) } }), /长度上限 60/],
  ];
  let response;
  context.mock.method(globalThis, 'fetch', async () => response);
  for (const [sample, reason] of cases) {
    response = sample;
    const result = await summarizeTitleAndState(conversation, { llm: gateway, titleStyle: 'keywords' });
    assert.equal(result.source, 'fallback-invalid');
    assert.match(result.error, reason);
    assert.equal(result.title, '');
  }
});

test('diagnostics distinguish HTTP errors, invalid schema, side topics and legacy responses', async context => {
  const legacy = { title: titles.standard, keepTitle: false, state: 'done' };
  const responses = [
    new Response('', { status: 503 }), completion('not-json'), completion({ ...legacy, keepTitle: 'false' }),
    completion({ ...legacy, titles: { short: '排查' } }), completion({ ...legacy, state: 'unknown' }),
    completion({ ...legacy, title: '评估 Node 升级' }), completion({ ...legacy, keepTitle: true, title: '评估 Node 升级' }), completion(legacy),
  ];
  context.mock.method(globalThis, 'fetch', async () => responses.shift());
  const check = () => testLlmConnection({ llm: gateway });
  assert.equal((await check()).transportOk, false);
  for (let index = 0; index < 4; index++) {
    const result = await check();
    assert.deepEqual([result.transportOk, result.schemaOk, result.ok], [true, false, false]);
  }
  const drift = await check();
  assert.deepEqual([drift.schemaOk, drift.topicOk, drift.ok], [true, false, false]);
  assert.equal((await check()).topicOk, false);
  const valid = await check();
  assert.equal(valid.ok, true);
  assert.equal(valid.sampleTitle, titles.standard);
});

test('summary fallback model takes over only after an actual primary failure', async context => {
  const primary = 'primary-model';
  const fallback = 'fallback-model';
  const models = [];
  const replies = [
    new Response('', { status: 401 }), completion(keywordReply),
    new Response('', { status: 503 }), completion(keywordReply),
    new Response(JSON.stringify({ choices: [{ message: { content: 'not-json' } }] }), {
      headers: { 'Content-Type': 'application/json' },
    }), completion(keywordReply),
    completion(keywordReply),
  ];
  context.mock.method(globalThis, 'fetch', async (url, request) => {
    models.push(JSON.parse(request.body).model);
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected model request');
    return reply;
  });
  const config = { llm: { ...gateway, model: primary, fallbackModel: fallback }, titleStyle: 'keywords' };
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await summarizeTitleAndState(conversation, config);
    assert.equal(result.source, 'llm');
    assert.equal(result.model, fallback);
    assert.equal(result.title, keywordTitles.standard);
  }
  assert.equal((await summarizeTitleAndState(conversation, config)).model, primary);
  assert.deepEqual(models, [primary, fallback, primary, fallback, primary, fallback, primary]);
  assert.equal(config.llm.model, primary);
  assert.equal(config.llm.fallbackModel, fallback);
});

test('an oversized response can use one fallback request within the sidebar budget', async context => {
  const calls = [];
  const config = { llm: { ...gateway, fallbackModel: 'backup' }, titleStyle: 'keywords', titleLength: 'short' };
  context.mock.method(globalThis, 'fetch', async (url, request) => {
    const { model } = JSON.parse(request.body);
    calls.push(model);
    const short = model === 'mock' ? '排查数据库连接池的启动问题' : '排查连接超时并重试';
    return completion({ ...keywordReply, summaries: { short } });
  });
  const result = await summarizeTitleAndState({ ...conversation, titleBudget: { chars: 16, sidebarColumns: 18 } }, config);
  assert.equal(result.title, '数据库 • 排查连接超时并重试');
  assert.deepEqual(calls, ['mock', 'mock', 'backup']);
});

test('summary fallback does not call a missing or duplicate model and keeps both failures bounded', async context => {
  const calls = [];
  context.mock.method(globalThis, 'fetch', async (url, request) => {
    calls.push(JSON.parse(request.body).model);
    return new Response('', { status: 503 });
  });
  const noFallback = await summarizeTitleAndState(conversation, {
    llm: { ...gateway, model: 'primary-model' }, titleStyle: 'keywords',
  });
  assert.equal(noFallback.source, 'fallback-http');
  assert.equal(calls.length, 1);

  calls.length = 0;
  const duplicate = await summarizeTitleAndState(conversation, {
    llm: { ...gateway, model: 'same-model', fallbackModel: 'same-model' }, titleStyle: 'keywords',
  });
  assert.equal(duplicate.source, 'fallback-http');
  assert.deepEqual(calls, ['same-model']);

  calls.length = 0;
  globalThis.fetch.mock.mockImplementation(async (url, request) => {
    calls.push(JSON.parse(request.body).model);
    return new Response('', { status: calls.length === 1 ? 503 : 401 });
  });
  const bothFailed = await summarizeTitleAndState(conversation, {
    llm: { ...gateway, model: 'primary-model', fallbackModel: 'fallback-model' }, titleStyle: 'keywords',
  });
  assert.equal(bothFailed.source, 'fallback-http');
  assert.match(bothFailed.error, /HTTP 503/);
  assert.match(bothFailed.error, /HTTP 401/);
  assert.deepEqual(calls, ['primary-model', 'fallback-model']);
});

test('summary fallback is not used by the standalone model connection test', async context => {
  const calls = [];
  context.mock.method(globalThis, 'fetch', async (url, request) => {
    calls.push(JSON.parse(request.body).model);
    return new Response('', { status: 503 });
  });
  const result = await testLlmConnection({
    llm: { ...gateway, model: 'primary-model', fallbackModel: 'fallback-model' },
  });
  assert.equal(result.transportOk, false);
  assert.deepEqual(calls, ['primary-model']);
});

test('all three preferences use a single visible character limit and never split a generated candidate', () => {
  const long = '中'.repeat(58);
  for (const titleLength of ['short', 'standard', 'detailed']) {
    const config = { ...defaultConfig(), titleLength };
    const candidates = { [titleLength]: long };
    assert.equal(selectTitle(candidates, config), long);
    assert.equal(selectDisplayTitle(candidates, config, 'waiting'), long);
    assert.equal(selectDisplayTitle({ [titleLength]: long + '文' }, config, 'waiting'), '');
    assert.equal(selectDisplayTitle({ [titleLength]: long + '文' }, config, 'waiting', false), long + '文');
    assert.equal(selectTitle(candidates, { ...config, llm: { maxTitleChars: 22 } }), '');
  }
  assert.equal(needsRetitle(long), false);
  assert.equal(countGraphemes('⏸️ 👩‍💻e\u0301'), 4);
  assert.equal(composeTitle('done', long, defaultConfig()), `✅ ${long}`);
  assert.equal(sanitizeCoreTitle('检查 Kubernetes 兼容性', 6), '检查');
  assert.equal(sanitizeCoreTitle('检查👩‍💻开发环境', 3), '检查👩‍💻');
});

test('progress reserves character and byte budgets and a fallback never cuts a DSH title', () => {
  const config = defaultConfig();
  const budget = titleBudget(config, 'dsh', 'waiting');
  assert.deepEqual(budget, { chars: 58, bytes: 73 });
  const candidates = { standard: '中'.repeat(25), short: '中'.repeat(24) };
  assert.equal(selectDisplayTitle(candidates, config, 'waiting', true, 80), candidates.short);
  assert.equal(selectDisplayTitle(candidates, config, 'waiting', false, 80), candidates.standard);
  assert.equal(extractFallbackCoreTitle(candidates.standard, budget.chars, budget.bytes), candidates.short);
});

test('forced history previews reuse one complete candidate from compatible model reply forms', async context => {
  const title = keywordTitles.standard;
  const json = JSON.stringify({ keyword: '数据库', summaries: { standard: '修复连接池超时' } });
  const replies = [
    { parsed: { title } }, { content: '```json\n' + json + '\n```' },
    { content: [{ type: 'text', text: json }] }, { content: title },
  ];
  const config = { llm: gateway, titleStyle: 'keywords' };
  context.mock.method(globalThis, 'fetch', async (url, request) => {
    const prompt = JSON.parse(request.body).messages[1].content;
    assert.match(prompt, /58 个可见字符/);
    assert.match(prompt, /73 字节/);
    return Response.json({ choices: [{ message: replies.shift() }] });
  });
  for (let index = 0; index < 4; index++) {
    const result = await summarizeTitleAndState({ ...conversation, forceRetitle: true, titleBudget: { chars: 58, bytes: 73 } }, config);
    assert.equal(result.title, title);
    assert.equal(result.state, 'done');
  }
  assert.equal(globalThis.fetch.mock.callCount(), 4);
});

test('an impossible marker and keyword combination is reported before requesting any model output', async context => {
  const mock = context.mock.method(globalThis, 'fetch', async () => completion(keywordReply));
  const config = { ...defaultConfig(), titleStyle: 'keywords', llm: { ...gateway, maxTitleChars: 8 }, prefixStyle: 'bracket' };
  const scoped = forAgent(config, 'codex');
  const result = await summarizeTitleAndState({ ...conversation, forceRetitle: true, titleBudget: titleBudget(scoped, 'codex', 'done') }, scoped);
  assert.equal(result.source, 'fallback-limit');
  assert.match(result.error, /进度标记/);
  assert.equal(mock.mock.callCount(), 0);
});

test('stage and count markers round-trip without consuming a manual core on delayed Desktop writes', () => {
  const base = defaultConfig();
  const manual = '✅ 自定  名称！';
  for (const prefixStyle of ['emoji', 'bracket', 'plain', 'focus', 'custom']) {
    for (const prefixPosition of ['prefix', 'suffix']) {
      const config = forAgent({ ...base, prefixStyle, prefixPosition, progressMode: 'detailed', prefixes: { running: '忙.' } }, 'codex');
      const current = runningTitle(manual, config, { phase: 'test', completed: 2, total: 4 });
      const record = { desktopTurn: 'turn', lastWrittenCore: manual, coreTitle: manual, lastWrittenTitle: current,
        desktopTitles: { running: current }, desktopRunningTitles: [] };
      for (const progress of [undefined, { phase: 'investigate' }, { phase: 'edit', completed: 1, total: 4 },
        { phase: 'publish' }, { completed: 0, total: 4 }]) {
        const rawTitle = runningTitle(manual, config, progress);
        record.desktopRunningTitles.push(rawTitle);
        assert.deepEqual(resolveTitleProtection(record, { rawTitle }), { coreTitle: manual, locked: false });
        const displayed = runningTitle('排查问题', config, progress);
        assert.deepEqual(parseTitlePrefix(displayed, config), { status: 'running', coreTitle: '排查问题' });
      }
      for (const rawTitle of ['💬 另一个  标题！', `${manual} ?`, `✓ ${manual}`]) {
        assert.deepEqual(resolveTitleProtection(record, { rawTitle }), { coreTitle: rawTitle, locked: true });
      }
      const original = record.desktopRunningTitles[0];
      assert.equal(resolveTitleProtection(record, { rawTitle: original, titleSource: 'manual' }).locked, true);
      const renamed = current.replace(manual, '用户  新名称！');
      assert.deepEqual(resolveTitleProtection(record, { rawTitle: renamed, titleSource: 'manual' }), { coreTitle: renamed, locked: true });
      const stale = { ...record, coreTitle: '新项目', lastWrittenCore: '新项目', lastWrittenTitle: '新项目' };
      assert.deepEqual(resolveTitleProtection(stale, { rawTitle: original }), { coreTitle: original, locked: true });
      const decorated = composeTitle('done', '项目', config);
      assert.equal(composeTitle('done', decorated, config, true, true), decorated);
    }
  }
  assert.deepEqual(parseTitlePrefix('🔍 排查中 ⏳ ⏳ ⏳ ⏳ 更新游戏数据'), { status: 'running', coreTitle: '更新游戏数据' });
  assert.equal(parseTitlePrefix('🔍 排查中的资料').coreTitle, '🔍 排查中的资料');
  assert.equal(parseTitlePrefix('⏳ 12/15 游戏').coreTitle, '12/15 游戏');
  assert.equal(parseTitlePrefix('🔍 排查中 12/15 游戏', { ...base, progressMode: 'stage' }).coreTitle, '12/15 游戏');
});

test('custom suffixes, silent and disabled states respect manual punctuation and desktop echoes', () => {
  const config = defaultConfig();
  const custom = { ...config, prefixPosition: 'suffix', prefixStyle: 'custom', prefixes: { waiting: '[?]', done: '', running: '...' } };
  const manual = '⚠️ 项目  #2!';
  const printed = composeTitle('waiting', manual, custom, true, true);
  assert.equal(printed, `${manual} [?]`);
  assert.equal(parseTitlePrefix(printed, custom).coreTitle, manual);
  assert.equal(composeTitle('done', manual, custom, true, true), manual);
  const record = { lastWrittenCore: manual, lastWrittenTitle: printed, desktopTitles: { running: `${manual} ...` } };
  assert.deepEqual(resolveTitleProtection(record, { rawTitle: `${manual} ...` }), { locked: false, coreTitle: manual });
  assert.deepEqual(resolveTitleProtection(record, { rawTitle: '⚠️ Atlas! [?]' }), { locked: true, coreTitle: '⚠️ Atlas!' });
  for (const prefixStyle of ['focus', 'off']) {
    const options = forAgent({ ...config, prefixStyle }, 'codex');
    assert.equal(composeTitle('done', '部署', options), '部署');
    assert.equal(composeTitle('running', '部署', options), prefixStyle === 'focus' ? '⏳ 部署' : '部署');
  }
});

test('greetings, localized titles and the first real task survive offline fallback', async () => {
  assert.equal(extractFallbackCoreTitle('你好哦！'), '你好哦');
  assert.equal(extractFallbackCoreTitle('你好！请帮我排查磁盘告警'), '排查磁盘告警');
  assert.ok(isGreeting('Hello! 👋'));
  assert.ok(isGreeting('测试一下。'));
  assert.ok(!isGreeting('测试部署方案'));
  for (const [language, currentTitle] of [['ja', 'API のみなおし'], ['ko', 'API 연동 지연 문제'], ['en', 'Connection Pool Timeout']]) {
    const result = await summarizeTitleAndState({ ...conversation, currentTitle }, { llm: { language, enabled: false } });
    assert.equal(result.title, currentTitle);
    assert.ok(result.keepTitle);
  }
  assert.ok(needsRetitle('会话工具部署', 'en'));
  assert.equal(needsRetitle('テスト • 排查连接问题', 'zh-CN'), false);
  assert.equal(needsRetitle('测试 • テスト接続', 'zh-CN'), true);
  const result = await summarizeTitleAndState({ userMessages: ['你好哦！', '帮我排查磁盘告警'] }, { llm: { enabled: false } });
  assert.equal(result.title, '排查磁盘告警');
});

test('current blockers outrank completed substeps, while historical errors and polite follow-ups do not block', () => {
  for (const [text, status, detail = status] of [
    ['部署失败，HTTP 502，重试三次仍失败。', 'error'],
    ['GitHub CI 六组测试全部通过。期间一次 SQLite 并发测试失败，重跑及本机连续六次复测均通过。', 'done'],
    ['此前两项筛选断言失败，恢复原行为后已重跑通过。改动保留在本地，等待 P2 整阶段验收后提交。', 'waiting', 'review'],
    ['请验收。第一次测试失败，重跑后通过。', 'waiting', 'review'],
    ['第一轮失败，重试成功。测试结果为 150 通过，0 失败。', 'done'],
    ['已完成。失败次数 **0**。', 'done'],
    ['校验已完成。镜像缺失或校验失败时，将自动重试。', 'done'],
    ['测试失败，重新运行仍未通过。', 'error'],
    ['重跑仍不通过。', 'error'],
    ['首次失败，重跑成功率 0%。', 'error'],
    ['测试已完成，无需等待验收。', 'done'],
    ['测试失败，暂时还不可以验收。', 'error'],
    ['Tests passed. Rerun failed.', 'error'],
    ['Deployment failed. Retest passed.', 'error'],
    ['推送失败。本地复测均通过。', 'error'],
    ['部署失败，本地测试全部通过。', 'error'],
    ['首次测试失败，已重试并通过。', 'done'],
    ['首次测试失败，复测均通过，但推送仍失败。', 'error'],
    ['10 次提交一直无法通过在线更新获取。首次下载遇到网络错误，重试后成功。如果仍无法更新，可以使用正式 ZIP。', 'done'],
    ['已完成发布。之前' + '的更新记录'.repeat(260) + '中的部署失败。', 'done'],
    ['之前' + '的更新记录'.repeat(260) + '中的部署失败。当前测试仍失败。', 'error'],
    ['已完成。上次用户中断了任务。', 'done'],
    ['已完成，上次用户中断了当前任务。', 'done'],
    ['已修复旧版无法完成发布的问题。日志显示“推送失败”。', 'done'],
    ['已完成发布。旧版报错时无法连接服务。', 'done'],
    ['本次交付完成，未发现测试失败。', 'done'],
    ['本次共修复了两类问题，分别是网络连接失败和部署超时。', 'done'],
    ['如果仍无法连接，请检查代理。若测试未通过，请查看日志。', 'done'],
    ['如仍无法连接，请重试。若部署仍失败，则无法通过验收。', 'done'],
    ['已修复。之前无法连接，现在重试成功。', 'done'],
    ['之前测试失败，但当前部署仍无法完成。', 'error'],
    ['已修复下载，但测试仍无法通过。', 'error'],
    ['当前版本无法通过验收。', 'error'],
    ['当前仍无法通过在线更新获取版本。', 'error'],
    ['目前仍然无法连接旧版客户端。', 'error'],
    ['本轮测试失败（与之前无关）。', 'error'],
    ['测试仍未通过全部检查。', 'error'],
    ['上轮发布过旧版本后本轮部署仍失败。', 'error'],
    ['测试全部通过，失败 10 项。', 'error'],
    ['测试全部通过，失败次数 **10**。', 'error'],
    ['已修复 socket hang up，回归测试全部通过。', 'done'],
    ['已修复，socket hang up 已不再出现。', 'done'],
    ['Oracle HTTP 502 已自动重试并成功，任务完成。', 'done'],
    ['Oracle HTTP 502 已处理，重新请求成功。', 'done'],
    ['两条历史 Chatflowsai 失败记录均正常显示为响应中断。', 'done'],
    ['Chatflowsai 失败记录均正常显示为响应中断。', 'done'],
    ['没有遗留失败测试或缺失文件。本次交验范围为 v19 失败诊断和回归测试加固。', 'waiting', 'review'],
    ['接下来会用模拟数据覆盖统计转正、首次刷新失败、双周期拦截等场景。', 'done'],
    ['失败记录均正常显示，但当前部署仍失败。', 'error'],
    ['用模拟数据覆盖首次刷新失败场景，实际测试失败。', 'error'],
    ['模拟测试仍失败、用例 2 未执行。', 'error'],
    ['模拟测试中数据库连接失败、用例被跳过。', 'error'],
    ['### 三、常见失败排查与避坑提醒\n* **审核失败常见原因**：资料不全。', 'done'],
    ['请留足余额，防止预授权导致余额不足扣款失败。', 'done'],
    ['* 如果提示地址校验失败，请核对邮编，不要反复试错（连续失败多次容易触发风控）。', 'done'],
    ['如果校验失败，请检查地址。实际校验仍失败。', 'error'],
    ['本次部署失败可能会影响服务。', 'error'],
    ['部署失败。如果重试失败，请联系维护人员。', 'error'],
    ['不要忽略这次部署失败，当前仍无法完成。', 'error'],
    ['测试仍失败。本次交验范围为 v19。', 'error'],
    ['本轮交验范围为失败诊断。已验收并推送。', 'done'],
    ['测试已通过。本次交验范围为失败诊断。', 'waiting', 'review'],
    ['上一步待授权执行。本轮交付待验收。', 'waiting', 'review'],
    ['请验收。下一步需要你授权。', 'waiting', 'permission'],
    ['要我清掉这三个文件吗？确认后我就删。', 'waiting'],
    ['已验收并推送，部署失败，尚未修复。', 'error'],
    ['已完成全部修改，之前的部署失败已回滚成功。', 'done'],
    ['已完成全部修改，测试失败项已全部修复。', 'done'],
    ['Oracle HTTP 502 重试后仍失败，部署未完成。', 'error'],
    ['已完成预检，但部署失败。', 'error'],
    ['已完成预检。请选择生产环境或测试环境，收到确认后我才能继续。', 'waiting'],
    ['请提供部署所需的项目编号，缺少该信息无法继续。', 'waiting'],
    ['完成啦，还需要调整吗？', 'done'],
    ['已提交修复，请验收。', 'waiting', 'review'],
    ['请授权后再继续。', 'waiting', 'permission'],
    ['Interrupted by user', 'error', 'interrupted'],
  ]) {
    assert.equal(heuristicInferFinalState(text), status, text);
    assert.equal(statusDetail(status, text), detail, text);
  }
});
