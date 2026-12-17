import { COPY, HERO_SESSIONS, SCENARIOS, LIFECYCLE_STEPS, STUDIO_STYLES, PROVIDER_CONFIGS, SAMPLE_JSONL } from './scenarios.mjs';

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
  pgMode: 'instant',
  scenarioId: 'stacktrace',
  outLang: 'en',
  lifecycleStep: 'permission',
  studioPreset: 'daily',
  studioStyle: 'keywords',
  studioPos: 'prefix',
  studioWidth: 280,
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
  renderStudio();
}

function renderHeroSidebar() {
  const dict = COPY[state.uiLang];
  const isAfter = state.heroMode === 'after';
  $('btnBefore').setAttribute('aria-pressed', String(!isAfter));
  $('btnAfter').setAttribute('aria-pressed', String(isAfter));
  $('heroFilters').hidden = !isAfter;
  $('heroSidebarHint').textContent = isAfter ? dict.sidebarHintAfter : dict.sidebarHintBefore;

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

  $('heroList').innerHTML = rows.map(s => {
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
  $('ctaNebius').addEventListener('click', () => {
    $('modeLive').click();
    $('pgProvider').value = 'nebius';
    syncProviderPreset('nebius');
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
  applyUiCopy();
  loadScenario('stacktrace');
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}
