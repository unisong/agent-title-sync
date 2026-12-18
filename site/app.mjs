import { COPY, HERO_SESSIONS, SCENARIOS, LIFECYCLE_STEPS, STUDIO_STYLES, PROVIDER_CONFIGS, SAMPLE_JSONL, SAMPLE_BATCH_TITLES } from './scenarios.mjs';

const $ = id => document.getElementById(id);
const STATE_MARKERS = {
  running: '⏳',
  waiting: '⏸️',
  permission: '🔐',
  review: '📋',
  done: '✅',
  error: '❌',
};

const state = {
  uiLang: 'en',
  heroMode: 'after',
  heroFilter: 'all',
  heroExpanded: false,
  pgMode: 'instant',
  scenarioId: 'stacktrace',
  outLang: 'en',
  lifecycleStep: 'permission',
  studioPreset: 'daily',
  studioStyle: 'keywords',
  studioPos: 'prefix',
  studioWidth: 280,
  batchFilter: 'all',
  batchHints: true,
  batchIsSample: true,
  batchResult: null,
};

function utf8Bytes(str) {
  return new TextEncoder().encode(str || '').length;
}

function graphemeCount(str) {
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    return [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(str || '')].length;
  }
  return Array.from(str || '').length;
}

function visualUnits(str) {
  let units = 0;
  for (const ch of Array.from(str || '')) {
    const code = ch.codePointAt(0) || 0;
    units += code > 0x2e80 ? 1.85 : 1;
  }
  return units;
}

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function applyUiCopy() {
  const dict = COPY[state.uiLang];
  document.documentElement.lang = state.uiLang === 'zh' ? 'zh-CN' : 'en';
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.dataset.i18n;
    if (dict[key]) el.textContent = dict[key];
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    const key = el.dataset.i18nPlaceholder;
    if (dict[key]) el.placeholder = dict[key];
  });
  $('siteLangToggle').textContent = state.uiLang === 'en' ? '中文' : 'EN';
  renderHeroSidebar();
  renderScenarioButtons();
  renderLifecycleSteps();
  renderBatch(true);
  renderStudio();
}

function renderHeroSidebar() {
  const dict = COPY[state.uiLang];
  const isAfter = state.heroMode === 'after';
  $('btnBefore').setAttribute('aria-pressed', String(!isAfter));
  $('btnAfter').setAttribute('aria-pressed', String(isAfter));
  $('heroFilters').hidden = !isAfter;
  $('heroSidebarHint').textContent = isAfter ? dict.sidebarHintAfter : dict.sidebarHintBefore;
  const heroChanged = HERO_SESSIONS.filter(s => s.before !== (state.uiLang === 'zh' ? s.afterZh : s.afterEn)).length;
  const badgeEl = $('heroChangedBadge');
  if (badgeEl) {
    badgeEl.textContent = isAfter
      ? (state.uiLang === 'zh' ? `已改名 ${heroChanged} / ${HERO_SESSIONS.length} 条` : `${heroChanged} / ${HERO_SESSIONS.length} titles changed`)
      : (state.uiLang === 'zh' ? `待优化 ${heroChanged} / ${HERO_SESSIONS.length} 条` : `${heroChanged} / ${HERO_SESSIONS.length} noisy titles`);
    badgeEl.className = 'status-badge ' + (isAfter ? 'ok' : 'info');
  }

  const counts = {
    all: HERO_SESSIONS.length,
    attention: HERO_SESSIONS.filter(s => s.attention).length,
    permission: HERO_SESSIONS.filter(s => s.attention === 'permission').length,
    waiting: HERO_SESSIONS.filter(s => s.attention === 'waiting').length,
    review: HERO_SESSIONS.filter(s => s.attention === 'review').length,
  };
  $('heroFilters').querySelectorAll('button[data-filter]').forEach(btn => {
    const f = btn.dataset.filter;
    btn.setAttribute('aria-pressed', String(state.heroFilter === f));
    const badge = btn.querySelector('.cnt');
    if (badge) badge.textContent = String(counts[f] ?? 0);
  });

  const rows = HERO_SESSIONS.filter(s => {
    if (!isAfter || state.heroFilter === 'all') return true;
    if (state.heroFilter === 'attention') return Boolean(s.attention);
    return s.attention === state.heroFilter;
  });
  const canCollapse = (!isAfter || state.heroFilter === 'all') && rows.length > 4;
  const visibleRows = canCollapse && !state.heroExpanded ? rows.slice(0, 4) : rows;
  const moreBtn = $('heroMoreBtn');
  if (moreBtn) {
    moreBtn.hidden = !canCollapse;
    moreBtn.textContent = state.heroExpanded ? dict.heroShowLess : dict.heroShowAll;
    moreBtn.setAttribute('aria-expanded', String(state.heroExpanded));
  }

  $('heroList').innerHTML = visibleRows.map(s => {
    const title = isAfter ? (state.uiLang === 'zh' ? s.afterZh : s.afterEn) : s.before;
    const meta = isAfter ? (state.uiLang === 'zh' ? s.metaZh : s.metaEn) : (state.uiLang === 'zh' ? '无状态标记 · 需点开查看' : 'No status marker · open to check');
    return `<div class="session-row ${isAfter ? 'st-' + s.status : 'st-raw'}">
      <div class="session-top">
        <span class="agent-chip">${esc(s.agent)}</span>
        <span class="session-time">${esc(s.time)}</span>
      </div>
      <div class="session-title">${esc(title)}</div>
      <div class="session-meta">${esc(meta)}</div>
    </div>`;
  }).join('');
}

function renderScenarioButtons() {
  $('scenarioButtons').innerHTML = SCENARIOS.map(sc => {
    const label = state.uiLang === 'zh' ? sc.labelZh : sc.labelEn;
    return `<button type="button" class="pill-btn" data-scenario="${sc.id}" aria-pressed="${sc.id === state.scenarioId}">${esc(label)}</button>`;
  }).join('');
  const active = SCENARIOS.find(s => s.id === state.scenarioId);
  if (active) {
    $('scenarioDesc').textContent = state.uiLang === 'zh' ? active.descZh : active.descEn;
    $('pgRawBefore').textContent = active.rawBefore;
  }
}

function loadScenario(id) {
  const sc = SCENARIOS.find(s => s.id === id);
  if (!sc) return;
  state.scenarioId = id;
  $('pgTurns').value = sc.turns.join('\n');
  $('pgAssistant').value = sc.assistant;
  $('pgCurrentTitle').value = sc.currentTitle;
  renderScenarioButtons();
  runInstant(sc);
}

function heuristicSummarize(turns, assistant, currentTitle, outLang) {
  const primary = turns.find(t => t.trim().length > 4) || turns[0] || 'Untitled task';
  const cleaned = primary
    .replace(/^(hi|hello|hey|你好|请帮我|帮我|please|can you)\s*/i, '')
    .replace(/[#*`]/g, '')
    .replace(/\b(at|in)\s+[\w./\\-]+:\d+(:\d+)?/g, '')
    .replace(/Error:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(/\s+/);
  const shortCore = words.slice(0, 4).join(' ').slice(0, 26) || 'Task';
  const stdCore = words.slice(0, 7).join(' ').slice(0, 44) || shortCore;
  const detCore = words.slice(0, 11).join(' ').slice(0, 58) || stdCore;
  const low = assistant.toLowerCase();
  const st = /permission|approve|授权/.test(low) ? 'permission'
    : /review|ready for|验收/.test(low) ? 'review'
      : /\?|would you like|确认|是否/.test(low) ? 'waiting'
        : /fail|error|exception|报错/.test(low) ? 'error' : 'done';
  const keepTitle = Boolean(currentTitle.trim() && turns.length >= 3 && /by the way|btw|顺便|顺口/i.test(turns[turns.length - 1] || ''));
  return {
    keepTitle,
    state: st,
    keyword: outLang === 'zh-CN' ? '任务' : 'Task',
    titles: {
      short: keepTitle ? currentTitle.trim() : shortCore,
      standard: keepTitle ? currentTitle.trim() : stdCore,
      detailed: keepTitle ? currentTitle.trim() : detCore,
    },
    reason: keepTitle
      ? 'Heuristic detected a late side question (BTW / 顺便) and preserved the existing title.'
      : 'Heuristic client-side summary (switch to Live Open Model for full LLM inference).',
  };
}

function displayPlaygroundResult(res, meta = {}) {
  const marker = STATE_MARKERS[res.state] || '✅';
  const core = res.keepTitle && $('pgCurrentTitle').value.trim() ? $('pgCurrentTitle').value.trim() : res.titles.standard;
  $('pgFinalTitle').textContent = `${marker} ${core}`;
  $('pgKeepBadge').textContent = res.keepTitle ? 'keepTitle: true (Protected)' : 'keepTitle: false (Updated)';
  $('pgKeepBadge').className = 'status-badge ' + (res.keepTitle ? 'ok' : 'info');
  $('pgStateBadge').textContent = `state: ${res.state}`;
  $('pgLatencyBadge').textContent = meta.latencyMs !== undefined ? `${meta.latencyMs} ms · ${meta.model || 'live'}` : 'Instant · 0 ms';
  $('pgReason').textContent = res.reason || '';
  $('pgCandidates').innerHTML = ['short', 'standard', 'detailed'].map(k => {
    const val = res.titles[k] || '';
    return `<div class="cand-row"><span class="cand-key">${k}</span><span class="cand-val">${esc(val)}</span><span class="cand-meta">${graphemeCount(val)} ch · ${utf8Bytes(val)} B</span></div>`;
  }).join('');
  $('pgRawJson').textContent = JSON.stringify({
    keepTitle: res.keepTitle,
    state: res.state,
    keyword: res.keyword,
    titles: res.titles,
  }, null, 2);
}

function runInstant(forcedScenario) {
  const turns = $('pgTurns').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const assistant = $('pgAssistant').value.trim();
  const currentTitle = $('pgCurrentTitle').value.trim();
  const sc = forcedScenario || SCENARIOS.find(s => s.id === state.scenarioId);
  const isUnmodified = sc && turns.join('\n') === sc.turns.join('\n') && currentTitle === sc.currentTitle;
  const res = isUnmodified && sc.results[state.outLang]
    ? sc.results[state.outLang]
    : heuristicSummarize(turns, assistant, currentTitle, state.outLang);
  $('pgLiveError').hidden = true;
  displayPlaygroundResult(res, { model: 'instant' });
}

function buildProductionPrompt(turns, assistant, currentTitle, outLang) {
  const langMap = {
    en: 'English (concise natural task title, preserve technical identifiers)',
    'zh-CN': '简体中文 (preserve technical identifiers like Git, SQLite, API, OAuth2)',
    ja: '日本語 (preserve technical identifiers)',
    ko: '한국어 (preserve technical identifiers)',
  };
  const system = [
    'You are the global main-topic title summarizer and latest-turn status classifier for Agent Title Sync.',
    'Output STRICT JSON only with schema: {"keepTitle": boolean, "state": "running"|"waiting"|"permission"|"review"|"done"|"error", "keyword": string, "titles": {"short": string, "standard": string, "detailed": string}}.',
    '1. Summarize the overarching goal across the whole conversation. Never drift to a late side question (e.g. "BTW should I upgrade Node?").',
    '2. Set keepTitle=true if currentTitle already captures the main goal and the latest turn is only a minor detour.',
    '3. Target language: ' + (langMap[outLang] || langMap.en) + '.',
    '4. Format each title as "<keyword> • <concise task summary>". No status emoji, quotes, or trailing periods.',
    '5. Provide short (<=28 chars), standard (<=48 chars), detailed (<=60 chars).',
  ].join('\n');
  const user = JSON.stringify({ currentTitle, userMessages: turns, latestAssistantReply: assistant }, null, 2);
  return { system, user };
}

async function runLiveModel() {
  const baseUrl = $('pgBaseUrl').value.trim().replace(/\/+$/, '');
  const model = $('pgModel').value.trim();
  const apiKey = $('pgApiKey').value.trim();
  const errBox = $('pgLiveError');
  errBox.hidden = true;
  if (!baseUrl || !model) {
    errBox.textContent = 'Please enter both Base URL and Model ID.';
    errBox.hidden = false;
    return;
  }
  const turns = $('pgTurns').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const assistant = $('pgAssistant').value.trim();
  const currentTitle = $('pgCurrentTitle').value.trim();
  const { system, user } = buildProductionPrompt(turns, assistant, currentTitle, state.outLang);
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const btn = $('pgRunBtn');
  btn.disabled = true;
  const started = performance.now();
  try {
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        temperature: 0.15,
        max_tokens: 512,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
    const latencyMs = Math.round(performance.now() - started);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} — check API key, endpoint, or model ID.`);
    }
    const data = await resp.json();
    const raw = data?.choices?.[0]?.message?.content || '';
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('Model response did not contain valid JSON.');
    const parsed = JSON.parse(jsonMatch[0]);
    const titles = parsed.titles || { short: parsed.title || '', standard: parsed.title || '', detailed: parsed.title || '' };
    titles.standard ||= titles.short || titles.detailed;
    titles.short ||= titles.standard;
    titles.detailed ||= titles.standard;
    displayPlaygroundResult({
      keepTitle: Boolean(parsed.keepTitle),
      state: STATE_MARKERS[parsed.state] ? parsed.state : 'done',
      keyword: parsed.keyword || '',
      titles,
      reason: `Live inference succeeded on ${baseUrl}.`,
    }, { latencyMs, model });
  } catch (err) {
    errBox.innerHTML = `${esc(err.message || String(err))}<br><span class="muted">If the browser blocked CORS, run locally with the CLI:</span> <code>node ./bin/agent-title-sync.mjs init --preset nebius --lang en &amp;&amp; node ./bin/agent-title-sync.mjs test-llm</code>`;
    errBox.hidden = false;
  } finally {
    btn.disabled = false;
  }
}

async function fetchLiveModels() {
  const baseUrl = $('pgBaseUrl').value.trim().replace(/\/+$/, '');
  const apiKey = $('pgApiKey').value.trim();
  const status = $('pgModelsStatus');
  if (!baseUrl) return;
  status.textContent = 'Fetching /v1/models…';
  const headers = { Accept: 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  try {
    const resp = await fetch(`${baseUrl}/models`, { headers });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const list = (Array.isArray(data) ? data : data?.data || []).map(m => typeof m === 'string' ? m : m?.id).filter(Boolean);
    if (!list.length) {
      status.textContent = 'Endpoint returned no models.';
      return;
    }
    const dl = $('pgModelSuggestions');
    dl.innerHTML = list.slice(0, 80).map(id => `<option value="${esc(id)}"></option>`).join('');
    status.textContent = `Loaded ${list.length} models (type or select in Model ID).`;
  } catch (err) {
    status.textContent = `Could not fetch /v1/models (${err.message}). You can still type a Model ID manually.`;
  }
}

function renderLifecycleSteps() {
  $('lifecycleSteps').innerHTML = LIFECYCLE_STEPS.map(step => {
    const label = state.uiLang === 'zh' ? step.labelZh : step.labelEn;
    return `<button type="button" class="step-btn" data-step="${step.id}" aria-pressed="${step.id === state.lifecycleStep}">${esc(label)}</button>`;
  }).join('');
  const active = LIFECYCLE_STEPS.find(s => s.id === state.lifecycleStep) || LIFECYCLE_STEPS[0];
  const core = state.uiLang === 'zh' ? '支付 • 校验 Stripe Webhook HMAC 签名' : 'Payments • Verify Stripe webhook HMAC signature';
  $('lifecyclePreview').textContent = `${active.marker} ${core}`;
  $('lifecycleMeta').textContent = `${active.hook} · ${state.uiLang === 'zh' ? active.noteZh : active.noteEn}`;
}

function renderStudio() {
  const langKey = state.uiLang === 'zh' ? 'zh' : 'en';
  const styleDef = STUDIO_STYLES[state.studioStyle] || STUDIO_STYLES.keywords;
  const cands = styleDef[langKey];
  const w = state.studioWidth;
  $('studioWidthVal').textContent = `${w} px`;
  $('studioFrame').style.width = `${w}px`;

  document.querySelectorAll('[data-studio-preset]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.studioPreset === state.studioPreset)));
  const styleSel = $('studioStyle');
  if (styleSel.options.length === 0) {
    for (const [k, v] of Object.entries(STUDIO_STYLES)) styleSel.add(new Option(v.labelEn, k));
  }
  [...styleSel.options].forEach(opt => {
    const v = STUDIO_STYLES[opt.value];
    if (v) opt.textContent = state.uiLang === 'zh' ? v.labelZh : v.labelEn;
  });
  styleSel.value = state.studioStyle;

  const maxUnits = Math.max(14, Math.floor((w - 28) / 7.4));
  const pickCandidate = marker => {
    const order = state.studioPreset === 'compact' ? ['short'] : ['detailed', 'standard', 'short'];
    for (const tier of order) {
      const text = marker
        ? (state.studioPos === 'prefix' ? `${marker} ${cands[tier]}` : `${cands[tier]} ${marker}`)
        : cands[tier];
      if (visualUnits(text) <= maxUnits || tier === 'short') return { tier, text };
    }
    return { tier: 'short', text: cands.short };
  };

  const rows = [
    { label: state.uiLang === 'zh' ? '进行中' : 'Running', marker: state.studioPreset === 'compact' ? '⏳' : (state.uiLang === 'zh' ? '🧪 测试中' : '🧪 Testing') },
    { label: state.uiLang === 'zh' ? '待验收' : 'Review', marker: '📋' },
    { label: state.uiLang === 'zh' ? '已完成' : 'Done', marker: state.studioPreset === 'quiet' ? '' : '✅' },
  ];

  $('studioFrame').innerHTML = rows.map(r => {
    const picked = pickCandidate(r.marker);
    return `<div class="studio-row">
      <span class="studio-tag">${esc(r.label)} · <em>${picked.tier}</em></span>
      <span class="studio-text" title="${esc(picked.text)}">${esc(picked.text)}</span>
    </div>`;
  }).join('');

  const sampleLine = pickCandidate('🧪').text;
  const bytes = utf8Bytes(sampleLine);
  $('studioBudget').textContent = `${graphemeCount(sampleLine)} graphemes · ${bytes} / 80 UTF-8 bytes (${bytes <= 80 ? 'OK' : 'over DSH cap'})`;
}

function parseJsonlTranscript(rawText, filename) {
  const lines = rawText.split(/\r?\n/).filter(Boolean);
  const users = [];
  let lastAssistant = '';
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      const role = obj?.message?.role || obj?.role || obj?.type;
      const content = obj?.message?.content ?? obj?.content ?? obj?.text ?? '';
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content) ? content.map(p => p?.text || '').join(' ') : '';
      if (!text.trim()) continue;
      if (role === 'user') users.push(text.trim());
      else if (role === 'assistant') lastAssistant = text.trim();
    } catch {
      // skip malformed line
    }
  }
  const summary = heuristicSummarize(users.length ? users : [filename], lastAssistant, '', state.outLang);
  const marker = STATE_MARKERS[summary.state] || '✅';
  $('jsonlResult').innerHTML = `
    <div class="jsonl-card">
      <div class="jsonl-head"><strong>${esc(filename)}</strong><span class="muted">${lines.length} lines · ${users.length} user turns · 0 bytes uploaded</span></div>
      <div class="jsonl-preview">${esc(marker + ' ' + summary.titles.standard)}</div>
      <div class="muted">${esc('Detected state: ' + summary.state + ' · First turn: ' + (users[0] || '(none)').slice(0, 140))}</div>
    </div>`;
}

const BATCH_CATEGORIES = [
  { re: /\b(oauth2?|pkce|jwt|rbac|auth|login|sign[- ]?in|sso|token)\b|权限|登录|鉴权|认证|令牌/i, en: 'Auth', zh: '权限' },
  { re: /\b(postgres(?:ql)?|mysql|sqlite|node:sqlite|mongo|prisma|drizzle|sql|pool|migration|schema|redis|rds|5432)\b|数据库|连接池|迁移/i, en: 'Database', zh: '数据库' },
  { re: /\b(stripe|webhook|billing|payment|invoice|checkout|refund)\b|支付|计费|结算/i, en: 'Payments', zh: '支付' },
  { re: /\b(github actions?|ci|cd|workflow|release|sha-?256|docker|deploy|build|pipeline)\b|打包|发布|部署|流水线/i, en: 'CI', zh: 'CI' },
  { re: /\b(css|grid|flex|tailwind|drawer|modal|mobile|viewport|layout|sidebar|button|dark mode|ui)\b|样式|界面|布局|侧栏|移动端/i, en: 'UI', zh: '界面' },
  { re: /\b(tests?|spec|jest|vitest|playwright|pytest|coverage|assert)\b|测试|单测|验收/i, en: 'Tests', zh: '测试' },
  { re: /\b(api|endpoint|cors|sse|websocket|graphql|rest|fetch|http|econnrefused|econnreset|timeout|retry)\b|接口|请求|超时|重试/i, en: 'API', zh: '接口' },
  { re: /\b(readme|docs?|changelog|markdown)\b|文档|说明/i, en: 'Docs', zh: '文档' },
  { re: /\b(perf|slow|latency|memory|leak|cache|optimi[sz](?:e|ing)|benchmark)\b|性能|优化|缓存|内存/i, en: 'Perf', zh: '性能' },
  { re: /\b(error|exception|typeerror|referenceerror|syntaxerror|bug|crash|fail(?:ed|ing)?|fix)\b|报错|异常|崩溃|修复|排查/i, en: 'Fix', zh: '修复' },
];

const LEADING_STATUS_RE = /^(?:⏳|⏸️|⏸|🔐|📋|✅|❌|🧪|🔧)\s*/u;
const STRUCTURED_RE = /^[^\s•·]{1,18}\s+[•·]\s+\S+/u;
const PLACEHOLDER_RE = /^(?:untitled(?:\s+(?:session|chat|conversation))?(?:\s+[a-z0-9_-]+)?|new\s+(?:session|chat|conversation)(?:\s+\d+)?|未命名(?:会话|对话)?(?:\s*[a-z0-9_-]+)?|新(?:会话|对话)(?:\s*\d+)?)$/i;
const RAW_NOISE_RE = /\b(?:at|in)\s+[\w.$./\\-]+(?::\d+){1,2}|\([\w./\\-]+(?::\d+){1,2}\)|\b(?:Error|TypeError|ReferenceError|SyntaxError|ECONNREFUSED|ECONNRESET|UnhandledPromiseRejection)\b|https?:\/\/\S+|^\s*(?:#+|>|[-*•]|\d+[.)]|\[[^\]]{1,24}\])\s*|[`“”"']|\.\.\.$/i;
const FILLER_PREFIX_RE = /^(?:(?:hi|hello|hey|please|pls|can you|could you|would you|help me(?: to)?|i need you to|i want(?: you)? to|let['’]?s|quick question)\b[,:!\s]*|(?:你好|您好|嗨|请帮我|麻烦帮我|麻烦|帮我|请|能不能|可以帮我|我想|帮忙)[，,：:\s]*)/i;
const FILLER_SUFFIX_RE = /(?:[\s,，]*(?:please|thanks|thank you|thx|asap|谢谢|感谢|辛苦了?))+[.!?。！？]*$/i;

function trimAtBoundary(text, isZh) {
  const clean = text.trim();
  if (isZh) {
    const segs = Array.from(clean);
    return segs.length <= 26 ? clean : segs.slice(0, 25).join('').replace(/[，,、；;：:\s]+$/, '');
  }
  if (clean.length <= 44) return clean;
  const cut = clean.slice(0, 44);
  const lastSpace = cut.lastIndexOf(' ');
  const trimmed = lastSpace >= 18 ? cut.slice(0, lastSpace) : cut;
  return trimmed.replace(/[,;:—–\-\s]+$/, '');
}

export function cleanBatchTitle(rawLine, options = {}) {
  const before = String(rawLine || '').trim();
  const uiLang = options.uiLang === 'zh' ? 'zh' : 'en';
  const statusHints = options.statusHints !== false;
  const hasCjk = /[\u4e00-\u9fff]/.test(before);
  const lineZh = hasCjk || (uiLang === 'zh' && /^[\d\s#.,!?()-]+$/.test(before));

  const reason = (en, zh) => (uiLang === 'zh' ? zh : en);
  const withoutStatus = before.replace(LEADING_STATUS_RE, '').trim();
  const hasLeadingStatus = withoutStatus.length < before.length;

  // Keep already-structured titles (emoji + separator or "Topic • Summary") untouched.
  if (
    !RAW_NOISE_RE.test(withoutStatus) &&
    ((hasLeadingStatus && /[•·]/.test(withoutStatus) && withoutStatus.length <= 68) ||
      (STRUCTURED_RE.test(withoutStatus) && withoutStatus.length <= 64))
  ) {
    return { before, after: before, changed: false, category: '', reason: reason('Already structured', '已规范，保留') };
  }

  // Flag generic placeholder titles explicitly.
  if (PLACEHOLDER_RE.test(withoutStatus)) {
    const after = lineZh ? '会话 • 等待首轮对话摘要' : 'Session • Needs first-turn summary';
    return { before, after, changed: after !== before, category: lineZh ? '会话' : 'Session', reason: reason('Placeholder title', '占位符标题') };
  }

  const isPoliteRequest = /^(?:hi|hello|hey)?[\s,]*(?:can|could|would)\s+you\s+(?:please\s+)?(?:fix|refactor|add|update|help|check|write|build|remove|create|implement|optimize)\b/i.test(withoutStatus);
  const isError = /\b(?:Error|TypeError|ReferenceError|SyntaxError|ECONNREFUSED|ECONNRESET|UnhandledPromiseRejection|exception|failed|crash)\b|报错|异常|崩溃/i.test(withoutStatus);
  const isReview = /\b(?:ready for review|for review|please review)\b|待验收|等待验收|请验收/i.test(withoutStatus);
  const isQuestion = !isPoliteRequest && (/[?？]$/.test(withoutStatus) || /\b(?:should i|why is|why does|how do|how to|is it)\b|为什么|怎么|是否|要不要/i.test(withoutStatus));

  const hasNoise = RAW_NOISE_RE.test(before) || FILLER_PREFIX_RE.test(withoutStatus) || FILLER_SUFFIX_RE.test(withoutStatus);
  const maxConcise = lineZh ? 22 : 38;
  if (!hasNoise && !isError && !isReview && !isQuestion && Array.from(before).length <= maxConcise) {
    return { before, after: before, changed: false, category: '', reason: reason('Already concise', '已足够精简，保留') };
  }

  const matchedCat = BATCH_CATEGORIES.find(c => c.re.test(withoutStatus));
  const category = matchedCat ? (lineZh ? matchedCat.zh : matchedCat.en) : (lineZh ? '任务' : 'Task');

  let cleaned = withoutStatus
    .replace(/^\s*(?:#+|>)\s*/, '')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')
    .replace(/^\s*\[[^\]]{1,24}\]\s*/, '')
    .replace(/^[`“”"']+|[`“”"']+$/g, '')
    .replace(/\bat\s+[\w.$]+\s*\([^)]*\)/gi, '')
    .replace(/\b(?:at|in)\s+[\w.$./\\-]+(?::\d+){1,2}/gi, '')
    .replace(/\([\w./\\-]+(?::\d+){1,2}\)/g, '')
    .replace(/\b(?:TypeError|ReferenceError|SyntaxError|UnhandledPromiseRejection|Error):\s*/gi, '')
    .replace(/\s*—\s*ready for review\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip stacked conversational prefixes (e.g. "Hi, can you please help me ...").
  for (let i = 0; i < 4; i++) {
    const next = cleaned.replace(FILLER_PREFIX_RE, '').trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  cleaned = cleaned
    .replace(FILLER_SUFFIX_RE, '')
    .replace(/[。.!?！？…]+$/, '')
    .replace(/\.{2,}$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!lineZh && /^[a-z][a-z\s]/.test(cleaned)) {
    cleaned = cleaned[0].toUpperCase() + cleaned.slice(1);
  }
  if (!cleaned) cleaned = withoutStatus.replace(/\s+/g, ' ').trim();

  const core = trimAtBoundary(cleaned, lineZh);
  let marker = '';
  if (statusHints) {
    if (isError) marker = '❌';
    else if (isReview) marker = '📋';
    else if (isQuestion) marker = '⏸️';
  }
  const structured = STRUCTURED_RE.test(core) ? core : `${category} • ${core}`;
  const after = marker ? `${marker} ${structured}` : structured;
  const changed = after !== before;

  let why = reason('Cleaned & tagged', '已清洗并归类');
  if (!changed) why = reason('Already clean', '无需改动');
  else if (isError) why = reason('Stripped stack trace', '已精简报错堆栈');
  else if (isReview) why = reason('Tagged for review', '已标记待验收');
  else if (FILLER_PREFIX_RE.test(withoutStatus) || FILLER_SUFFIX_RE.test(withoutStatus)) why = reason('Removed filler words', '已去除口语客套');
  else if (before.length > 44) why = reason('Trimmed for sidebar', '已适配侧栏宽度');

  return { before, after, changed, category, reason: why };
}

export function cleanBatchTitles(rawText, options = {}) {
  const lines = String(rawText || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const items = lines.map((line, index) => ({ index: index + 1, ...cleanBatchTitle(line, options) }));
  const total = items.length;
  const changed = items.filter(item => item.changed).length;
  const unchanged = total - changed;
  const pctChanged = total ? Math.round((changed / total) * 100) : 0;
  return { total, changed, unchanged, pctChanged, items };
}

function renderBatch(fromLangSwitch = false) {
  const input = $('batchInput');
  if (!input) return;
  const dict = COPY[state.uiLang];
  if (fromLangSwitch && state.batchIsSample) {
    input.value = SAMPLE_BATCH_TITLES[state.uiLang].join('\n');
  }
  const result = cleanBatchTitles(input.value, { uiLang: state.uiLang, statusHints: state.batchHints });
  state.batchResult = result;

  const summaryEl = $('batchSummary');
  summaryEl.innerHTML = result.total
    ? `<span class="batch-stat">${esc(dict.batchStatTotal)} <strong>${result.total}</strong></span>` +
      `<span class="batch-stat is-changed">${esc(dict.batchStatChanged)} <strong>${result.changed} / ${result.total} (${result.pctChanged}%)</strong></span>` +
      `<span class="batch-stat is-kept">${esc(dict.batchStatKept)} <strong>${result.unchanged}</strong></span>`
    : `<span class="batch-stat">${esc(dict.batchStatTotal)} <strong>0</strong></span>`;

  $('batchCopyBtn').disabled = result.total === 0;
  const counts = { all: result.total, changed: result.changed, kept: result.unchanged };
  $('batchFilters').querySelectorAll('button[data-batch-filter]').forEach(btn => {
    const f = btn.dataset.batchFilter;
    btn.setAttribute('aria-pressed', String(state.batchFilter === f));
    const cnt = btn.querySelector('.cnt');
    if (cnt) cnt.textContent = String(counts[f] ?? 0);
  });

  const listEl = $('batchList');
  if (!result.total) {
    listEl.innerHTML = `<div class="batch-empty">${esc(dict.batchEmpty)}</div>`;
    return;
  }
  const visible = result.items.filter(item => {
    if (state.batchFilter === 'changed') return item.changed;
    if (state.batchFilter === 'kept') return !item.changed;
    return true;
  });
  if (!visible.length) {
    listEl.innerHTML = `<div class="batch-empty">${esc(dict.batchEmptyFilter)}</div>`;
    return;
  }
  listEl.innerHTML = visible.map(item => `
    <div class="batch-row ${item.changed ? 'is-changed' : 'is-kept'}">
      <div class="batch-row-top">
        <span class="status-badge ${item.changed ? 'info' : 'ok'}">${esc(item.changed ? dict.batchBadgeChanged : dict.batchBadgeKept)}</span>
        <span class="muted">${esc(item.reason)}</span>
      </div>
      ${item.changed ? `<div class="batch-before">${esc(item.before)}</div>` : ''}
      <div class="batch-after">${esc(item.after)}</div>
    </div>`).join('');
}

function syncProviderPreset(key) {
  const cfg = PROVIDER_CONFIGS[key] || PROVIDER_CONFIGS.nebius;
  $('pgBaseUrl').value = cfg.baseUrl;
  $('pgModel').value = cfg.model;
  $('pgModelSuggestions').innerHTML = cfg.models.map(id => `<option value="${esc(id)}"></option>`).join('');
  $('pgModelsStatus').textContent = '';
}

function init() {
  $('siteLangToggle').addEventListener('click', () => {
    state.uiLang = state.uiLang === 'en' ? 'zh' : 'en';
    applyUiCopy();
  });
  $('btnBefore').addEventListener('click', () => { state.heroMode = 'before'; renderHeroSidebar(); });
  $('btnAfter').addEventListener('click', () => { state.heroMode = 'after'; renderHeroSidebar(); });
  $('heroFilters').addEventListener('click', e => {
    const btn = e.target.closest('button[data-filter]');
    if (!btn) return;
    state.heroFilter = btn.dataset.filter;
    renderHeroSidebar();
  });
  $('heroMoreBtn')?.addEventListener('click', () => {
    state.heroExpanded = !state.heroExpanded;
    renderHeroSidebar();
  });

  $('modeInstant').addEventListener('click', () => {
    state.pgMode = 'instant';
    $('modeInstant').setAttribute('aria-pressed', 'true');
    $('modeLive').setAttribute('aria-pressed', 'false');
    $('liveConfig').hidden = true;
    $('pgLiveError').hidden = true;
    runInstant();
  });
  $('modeLive').addEventListener('click', () => {
    state.pgMode = 'live';
    $('modeInstant').setAttribute('aria-pressed', 'false');
    $('modeLive').setAttribute('aria-pressed', 'true');
    $('liveConfig').hidden = false;
  });
  $('pgProvider').addEventListener('change', e => syncProviderPreset(e.target.value));
  $('pgFetchModels').addEventListener('click', fetchLiveModels);

  $('scenarioButtons').addEventListener('click', e => {
    const btn = e.target.closest('button[data-scenario]');
    if (btn) loadScenario(btn.dataset.scenario);
  });
  $('pgOutLang').addEventListener('change', e => {
    state.outLang = e.target.value;
    if (state.pgMode === 'instant') runInstant();
  });
  $('pgRunBtn').addEventListener('click', () => {
    if (state.pgMode === 'live') runLiveModel();
    else runInstant();
  });

  $('lifecycleSteps').addEventListener('click', e => {
    const btn = e.target.closest('button[data-step]');
    if (!btn) return;
    state.lifecycleStep = btn.dataset.step;
    renderLifecycleSteps();
  });

  $('batchInput').addEventListener('input', () => { state.batchIsSample = false; });
  $('batchInput').addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') renderBatch();
  });
  $('batchHintsToggle').addEventListener('change', e => {
    state.batchHints = Boolean(e.target.checked);
    renderBatch();
  });
  $('batchRunBtn').addEventListener('click', () => renderBatch());
  $('batchSampleBtn').addEventListener('click', () => {
    state.batchIsSample = true;
    $('batchInput').value = SAMPLE_BATCH_TITLES[state.uiLang].join('\n');
    state.batchFilter = 'all';
    renderBatch();
  });
  $('batchClearBtn').addEventListener('click', () => {
    state.batchIsSample = false;
    $('batchInput').value = '';
    state.batchFilter = 'all';
    renderBatch();
    $('batchInput').focus();
  });
  $('batchFilters').addEventListener('click', e => {
    const btn = e.target.closest('button[data-batch-filter]');
    if (!btn) return;
    state.batchFilter = btn.dataset.batchFilter;
    renderBatch();
  });
  $('batchCopyBtn').addEventListener('click', async () => {
    const items = state.batchResult?.items || [];
    if (!items.length) return;
    try {
      await navigator.clipboard.writeText(items.map(i => i.after).join('\n'));
      $('batchCopyBtn').textContent = COPY[state.uiLang].batchCopied;
      setTimeout(() => { $('batchCopyBtn').textContent = COPY[state.uiLang].batchCopy; }, 1600);
    } catch {}
  });

  document.querySelectorAll('[data-studio-preset]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.studioPreset = btn.dataset.studioPreset;
      renderStudio();
    });
  });
  $('studioStyle').addEventListener('change', e => { state.studioStyle = e.target.value; renderStudio(); });
  $('studioPos').addEventListener('change', e => { state.studioPos = e.target.value; renderStudio(); });
  $('studioWidth').addEventListener('input', e => { state.studioWidth = Number(e.target.value); renderStudio(); });

  const drop = $('jsonlDrop');
  const fileInput = $('jsonlFile');
  drop.addEventListener('click', () => fileInput.click());
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', e => {
    e.preventDefault();
    drop.classList.remove('drag');
    const file = e.dataTransfer?.files?.[0];
    if (file) file.text().then(txt => parseJsonlTranscript(txt, file.name));
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) file.text().then(txt => parseJsonlTranscript(txt, file.name));
  });
  $('jsonlSampleBtn').addEventListener('click', () => parseJsonlTranscript(SAMPLE_JSONL, 'sample-claude-session.jsonl'));

  document.querySelectorAll('[data-copy]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const target = document.getElementById(btn.dataset.copy);
      if (!target) return;
      try {
        await navigator.clipboard.writeText(target.textContent.trim());
        btn.textContent = COPY[state.uiLang].copiedBtn;
        setTimeout(() => { btn.textContent = COPY[state.uiLang].copyBtn; }, 1600);
      } catch {}
    });
  });

  syncProviderPreset('nebius');
  $('batchInput').value = SAMPLE_BATCH_TITLES[state.uiLang].join('\n');
  applyUiCopy();
  loadScenario('stacktrace');
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}
