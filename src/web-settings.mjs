import { forAgent, DEFAULT_TITLE_CHARS, MIN_TITLE_CHARS, MAX_TITLE_CHARS, DSH_TITLE_BYTES } from './config.mjs';
import { selectDisplayTitle, composeTitle, runningTitle } from './title-utils.mjs';

const samples = {
  topic: ['连接池超时', '数据库连接池超时与重连', '数据库连接池高峰期超时与断线重连策略'],
  action: ['修复连接超时', '优化数据库连接池重连', '修复数据库连接池超时并验证高峰期重连'],
  question: ['为何连接超时？', '连接池为什么频繁超时？', '为什么高峰期数据库连接池会频繁超时？'],
  result: ['超时问题已修复', '连接池重连验证通过', '数据库连接池重连已通过高峰期压力测试'],
  natural: ['查查连接超时', '看看数据库为什么连不上', '排查高峰期数据库连不上和重试失败的原因'],
  keywords: ['数据库 · 排查超时', '数据库 · 修复连接池超时', '数据库 · 排查连接池超时并优化断线重连'],
  project: ['商城 · 重连', '商城 · 连接池超时修复', '商城后端 · 数据库连接池超时与重连策略'],
};

export function previewStyle(config, agent) {
  const scoped = forAgent(config, agent);
  const unsupported = !['all', 'codex', 'claude', 'dsh'].includes(agent) ? '此客户端仅支持基础状态。'
    : agent === 'codex' && !config.agents.codex.reconcile ? '开启自动补齐遗漏状态后，Codex 才能在侧栏更新阶段。'
      : !config.enabled || config.agents?.[agent]?.enabled === false || scoped.protectionMode === 'manual'
        ? '自动更新已暂停。侧栏不会更新阶段和步数。' : '';
  const progress = unsupported ? undefined : { phase: 'test', completed: 2, total: 5 };
  const [short, standard, detailed] = samples[scoped.titleStyle] || samples.topic;
  const titles = { short, standard, detailed };
  const compact = scoped.titleStyle === 'keywords' ? { short: '库 · 重连', standard: '数据库 · 重连' } : { short: '重连' };
  const visible = config.agents?.[agent]?.statusPrefix !== false;
  const byteLimit = agent === 'dsh' ? DSH_TITLE_BYTES : Infinity;
  const statuses = ['running', 'waiting', 'permission', 'review', 'done', 'error', 'interrupted', 'unknown'];
  const rows = statuses.map(status => {
    const title = selectDisplayTitle(titles, scoped, status, visible, byteLimit) ||
      selectDisplayTitle(compact, scoped, status, visible, byteLimit);
    if (status === 'running' && visible) return { status, title: runningTitle(title, scoped, progress, byteLimit) };
    return { status, title: composeTitle(status, title, scoped, visible, true) };
  });
  rows.push({ status: 'locked', title: composeTitle('waiting', '【Atlas】  v2.3  联调记录', scoped, visible, true) });
  rows.push({ status: 'fullyLocked', title: 'FPGA · 验收！' });
  return { rows, unsupported };
}

export const settingsForm = `
  <form id="settingsForm" hidden>
    <div class="toolbar between">
      <label class="check"><input type="checkbox" id="cfgEnabled" /> 启用自动同步</label>
      <div class="switch-row">
        <span class="note" id="settingsState" role="status"></span>
        <button type="button" id="restyleConfig">预览标题重排</button>
        <button type="button" id="regenerateConfig">去重新生成标题</button>
        <button type="button" id="outdatedConfig" title="先扫描旧标题，不调用模型">更新旧版标题</button>
        <button class="primary" type="submit" id="saveConfig">保存配置</button>
      </div>
    </div>
    <div class="settings-layout">
      <div>
        <section class="card">
          <div class="toolbar between">
            <h2>标题与进度</h2>
            <select id="styleAgent" aria-label="修改范围"></select>
          </div>
          <div id="scopeOptions" hidden>
            <div class="switch-row">
              <label class="check"><input id="agentEnabled" type="checkbox">启用</label>
              <label class="check"><input id="agentAuto" type="checkbox">自动改名</label>
              <label class="check"><input id="agentStatus" type="checkbox">显示进度</label>
            </div>
            <div id="desktopOption" hidden>
              <label class="check"><input id="desktopSync" type="checkbox">同步到 Codex 桌面侧栏（会额外调用工具）</label>
              <label class="check"><input id="reconcile" type="checkbox">MCP 或管理台运行时自动补齐已记录的遗漏状态</label>
            </div>
          </div>
          <div class="form-row"><label for="agentProtection">名称保护</label><select id="agentProtection"></select></div>
          <div class="form-row"><label for="cfgTitleStyle">命名风格</label><select id="cfgTitleStyle"></select></div>
          <div class="form-row"><label for="cfgTitleLength">表达详略</label><select id="cfgTitleLength" aria-describedby="detailHint"></select></div>
          <p class="note" id="detailHint">简洁点明主题，标准说明任务，详细补充关键背景。</p>
          <div class="form-row">
            <label for="cfgMaxChars">标题总字数上限</label>
            <div class="switch-row">
              <input type="number" required id="cfgMaxChars" min="${MIN_TITLE_CHARS}" max="${MAX_TITLE_CHARS}" value="${DEFAULT_TITLE_CHARS}" aria-describedby="limitHint" style="width:88px" />
              <span class="note">${MIN_TITLE_CHARS}–${MAX_TITLE_CHARS} 字，默认 ${DEFAULT_TITLE_CHARS} 字</span>
            </div>
          </div>
          <p class="note" id="limitHint">所有客户端和三档共用。自动标题按可见字符计数，包含进度标记和空格。手动名称不裁剪。DSH 另限 UTF-8 字节数，默认 ${DSH_TITLE_BYTES} 字节。</p>
          <div class="form-row"><label for="cfgPrefixStyle">进度样式</label><select id="cfgPrefixStyle"></select></div>
          <div class="form-row"><label for="cfgProgressMode">进度详略</label><select id="cfgProgressMode" aria-describedby="progressHint"></select></div>
          <p class="note" id="progressHint"></p>
          <div class="form-row"><label for="cfgPosition">进度位置</label><select id="cfgPosition"></select></div>
          <div id="customProgress" hidden>
            <p class="note">自定义进度标记，留空可隐藏该状态。</p>
            <div id="customFields"></div>
          </div>
          <p class="note">调整详略或进度样式后可预览标题重排。更换命名风格后，点「更新旧版标题」检查哪些会话需要重新生成。</p>
          <div class="form-row">
            <label for="cfgStallMinutes">疑似停滞提醒</label>
            <div class="switch-row">
              <input type="number" required id="cfgStallMinutes" min="0" max="1440" value="30" aria-describedby="stallHint" style="width:88px" />
              <span class="note">分钟，全局生效</span>
            </div>
          </div>
          <p class="note" id="stallHint">可设 5–1440 分钟，填 0 关闭。无活动超过此时间后，结合执行记录在总览提醒，不会终止任务。</p>
        </section>
        <section class="card">
          <div class="toolbar between">
            <h2>全局摘要模型</h2>
            <label class="check"><input type="checkbox" id="cfgLlmEnabled" /> 启用 AI 摘要</label>
          </div>
          <div class="form-row"><label for="cfgLanguage">目标语言</label><select id="cfgLanguage">
            <option value="zh-CN">简体中文</option><option value="ja">日本語</option>
            <option value="ko">한국어</option><option value="en">English</option>
          </select></div>
          <div class="form-row"><label for="cfgBaseUrl">OpenAI 兼容接口</label><input type="text" required id="cfgBaseUrl" placeholder="http://127.0.0.1:11434/v1" /></div>
          <div class="form-row"><label for="cfgModel">模型名称</label><input type="text" required id="cfgModel" placeholder="qwen2.5:3b" /></div>
          <div class="form-row"><label for="cfgRetitleTurns">自动重算轮次</label><input type="text" id="cfgRetitleTurns" placeholder="1, 3" /></div>
          <div class="form-row"><label for="cfgCustomInstr">额外命名要求</label><textarea id="cfgCustomInstr" rows="2" placeholder="例如，保留核心模块名称"></textarea></div>
        </section>
      </div>
      <aside class="card preview-pane">
        <div class="toolbar between"><h2>侧栏预览</h2><span id="previewScope" class="note"></span></div>
        <label class="width-line" for="previewWidth">显示宽度 <input id="previewWidth" type="range" min="150" max="400" step="10" value="260"><output id="widthValue" for="previewWidth">260 px</output></label>
        <div id="previewRows"></div>
        <p class="notice" id="previewClip" role="status" hidden></p>
        <p id="previewNote" class="note">使用中文示例，不会读取或修改真实会话。</p>
      </aside>
    </div>
  </form>
  <div id="settingsLoad" class="empty" role="status">正在读取配置…</div>`;

export function mountSettings({ api, toast, updateGlobalBadge, previewExisting, onSaved, agents, presets }) {
  const get = id => document.getElementById(id);
  const form = get('settingsForm');
  const labels = { running: '进行中', waiting: '等回复', done: '已完成', error: '异常', permission: '待授权',
    review: '待验收', interrupted: '已中断', unknown: '未知状态', locked: '锁定正文', fullyLocked: '完全锁定' };
  const choices = {
    protectionMode: ['agentProtection', { strict: '严格保护', smart: '智能识别', 'status-only': '只更新进度', manual: '仅手动修改' }],
    titleLength: ['cfgTitleLength', { short: '简洁', standard: '标准', detailed: '详细' }],
    titleStyle: ['cfgTitleStyle', { topic: '主题', action: '动作', question: '提问', result: '结果', natural: '自然表达', keywords: '关键词＋项目摘要', project: '项目名' }],
    prefixStyle: ['cfgPrefixStyle', { emoji: '表情符号', plain: '简洁符号', bracket: '中文标签', focus: '专注模式', off: '隐藏进度', custom: '自定义' }],
    progressMode: ['cfgProgressMode', { basic: '基础 · 仅状态', stage: '阶段 · 当前操作', detailed: '详细 · 阶段与完成步数' }],
    prefixPosition: ['cfgPosition', { prefix: '标题前', suffix: '标题后' }],
  };
  const toggles = { enabled: 'agentEnabled', autoRename: 'agentAuto', statusPrefix: 'agentStatus', desktopSync: 'desktopSync', reconcile: 'reconcile' };
  const agentSelect = get('styleAgent');
  const maxChars = get('cfgMaxChars');
  const stallMinutes = get('cfgStallMinutes');
  for (const [key, label] of Object.entries({ all: '全局默认', ...agents })) agentSelect.add(new Option(label, key));
  const customKeys = Object.keys(labels).slice(0, 8);
  for (const key of customKeys) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.id = 'mark-' + key;
    input.type = 'text';
    label.append(labels[key], input);
    get('customFields').append(label);
  }
  let draft;
  let dirty = false;
  let saving = false;
  let savedMaxChars;
  let otherChanges = false;
  let version = 0;
  let timer;
  const scope = () => agentSelect.value === 'all' ? draft : draft.agents[agentSelect.value];
  function updateSaveButton() {
    const valid = maxChars.validity.valid && stallMinutes.validity.valid;
    get('saveConfig').disabled = saving || !valid;
    get('settingsState').textContent = !stallMinutes.validity.valid ? '停滞提醒请填 5–1440 分钟或 0'
      : !maxChars.validity.valid ? '请检查标题总字数上限' : dirty ? '尚未保存' : '';
  }
  const setDirty = value => {
    dirty = value;
    updateSaveButton();
    for (const id of ['restyleConfig', 'regenerateConfig', 'outdatedConfig']) {
      get(id).disabled = dirty;
      get(id).title = dirty ? '请先保存当前配置' : id === 'outdatedConfig' ? '先扫描旧标题，不调用模型' : '';
    }
  };

  function resizePreview() {
    const width = get('previewWidth').value;
    get('widthValue').textContent = `${width} px`;
    get('previewRows').style.setProperty('--sample-width', `${width}px`);
    showClipping();
  }

  function showClipping() {
    if (!draft) return;
    const titles = [...get('previewRows').querySelectorAll('div > span:last-child')].slice(0, 8);
    const warning = get('previewClip');
    warning.hidden = !titles.some(title => title.clientWidth && title.scrollWidth > title.clientWidth);
    const suffix = (scope().prefixPosition ?? draft.prefixPosition) === 'suffix' &&
      (scope().prefixStyle ?? draft.prefixStyle) !== 'off' && scope().statusPrefix !== false;
    warning.textContent = suffix ? '当前宽度可能遮住进度标记。可改放标题前，或选择更短的标题。' : '部分标题显示不全。将鼠标停在标题上可查看全文。';
  }
  new ResizeObserver(showClipping).observe(get('previewRows'));

  function preview() {
    const revision = ++version;
    clearTimeout(timer);
    const agent = agentSelect.value;
    get('previewScope').textContent = agents[agent] || '全局默认';
    get('customProgress').hidden = scope().prefixStyle !== 'custom';
    const style = scope().prefixStyle || draft.prefixStyle;
    const hidden = style === 'off' || scope().statusPrefix === false;
    const silentRunning = style === 'custom' && !(scope().prefixes?.running ?? draft.prefixes.running);
    get('cfgPosition').disabled = hidden;
    get('cfgProgressMode').disabled = hidden || silentRunning;
    get('progressHint').textContent = hidden ? '已隐藏进度，侧栏仅显示标题正文。'
      : silentRunning ? '进行中标记为空，侧栏不会显示阶段或步数。'
        : '客户端提供执行记录时可显示阶段。仅在有明确计划时显示已完成步数和总数。';
    timer = setTimeout(async () => {
      try {
        const result = await api('/api/style-preview', { method: 'POST', body: { config: draft, agent } });
        if (revision !== version) return;
        if (result.unsupported && !hidden && !silentRunning) {
          get('cfgProgressMode').disabled = true;
          get('progressHint').textContent = result.unsupported;
        }
        const container = get('previewRows');
        container.replaceChildren();
        for (const row of result.rows) {
          const line = document.createElement('div');
          const label = document.createElement('span');
          label.textContent = labels[row.status];
          const title = document.createElement('span');
          title.textContent = row.title;
          title.title = row.title;
          line.append(label, title);
          container.append(line);
        }
        showClipping();
        const notes = [];
        if ((scope().titleStyle ?? draft.titleStyle) === 'keywords') {
          notes.push('左侧用一个关键词标明项目或主题，右侧概括具体动作。');
        }
        if ((scope().prefixStyle ?? draft.prefixStyle) === 'focus' && scope().statusPrefix !== false) {
          notes.push('专注模式隐藏已完成、已中断和未知状态的标记。');
        }
        if (result.rows.some(row => !row.title)) notes.push('部分示例放不下，可缩短进度标记或调高标题总字数上限。');
        get('previewNote').textContent = notes.join('') || '中文示例，不会修改真实会话。';
      } catch (error) {
        if (revision === version) get('previewNote').textContent = '预览失败，' + error.message;
      }
    }, 100);
  }

  function fillMarks() {
    const target = scope();
    const fallback = draft.prefixStyle === 'custom' ? draft.prefixes : presets[draft.prefixStyle];
    for (const key of customKeys) get('mark-' + key).value = target.prefixes?.[key] ?? fallback?.[key] ?? '';
  }

  function renderScope() {
    const agent = agentSelect.value;
    const target = scope();
    get('scopeOptions').hidden = target === draft;
    get('desktopOption').hidden = agent !== 'codex';
    if (target !== draft) {
      for (const [key, id] of Object.entries(toggles)) get(id).checked = Boolean(target[key]);
    }
    for (const [key, [id, values]] of Object.entries(choices)) {
      const select = get(id);
      select.replaceChildren();
      if (target !== draft) select.add(new Option('继承全局 · ' + values[draft[key]], ''));
      for (const [value, label] of Object.entries(values)) select.add(new Option(label, value));
      select.value = target[key] ?? '';
    }
    fillMarks();
    preview();
  }

  function populate(config) {
    draft = config;
    get('cfgEnabled').checked = draft.enabled;
    get('cfgLlmEnabled').checked = draft.llm.enabled;
    get('cfgLanguage').value = draft.llm.language;
    get('cfgBaseUrl').value = draft.llm.baseUrl;
    get('cfgModel').value = draft.llm.model;
    savedMaxChars = draft.llm.maxTitleChars ?? Number(maxChars.defaultValue);
    maxChars.value = savedMaxChars;
    stallMinutes.value = draft.stallMinutes ?? Number(stallMinutes.defaultValue);
    stallMinutes.setCustomValidity('');
    get('cfgRetitleTurns').value = draft.llm.retitleOnTurns.join(', ');
    get('cfgCustomInstr').value = draft.llm.customInstruction;
    otherChanges = false;
    setDirty(false);
    resizePreview();
    renderScope();
    form.hidden = false;
    get('settingsLoad').hidden = true;
    updateGlobalBadge(draft);
  }

  form.addEventListener('input', event => {
    const input = event.target;
    if (input === agentSelect) return renderScope();
    if (input.id === 'previewWidth') return resizePreview();
    if (input === maxChars || input === stallMinutes) {
      const minutes = stallMinutes.valueAsNumber;
      stallMinutes.setCustomValidity(minutes > 0 && minutes < 5 ? '请输入 5–1440 分钟，或输入 0 关闭。' : '');
      setDirty(otherChanges || !maxChars.validity.valid || maxChars.valueAsNumber !== savedMaxChars ||
        !stallMinutes.validity.valid || minutes !== draft.stallMinutes);
      if (input === stallMinutes) return;
      if (!input.validity.valid) return;
      draft.llm.maxTitleChars = input.valueAsNumber;
      return preview();
    }
    otherChanges = true;
    const target = scope();
    if (target !== draft) {
      for (const [key, id] of Object.entries(toggles)) {
        if (input.id === id) target[key] = input.checked;
      }
    }
    for (const [key, [id]] of Object.entries(choices)) {
      if (input.id === id) target[key] = input.value || null;
    }
    if (target.prefixStyle === 'custom') {
      target.prefixes = Object.fromEntries(customKeys.map(key => [key, get('mark-' + key).value]));
    } else if (input.id === 'cfgPrefixStyle') {
      target.prefixes = target === draft ? presets[target.prefixStyle] : null;
    }
    draft.enabled = get('cfgEnabled').checked;
    draft.llm.enabled = get('cfgLlmEnabled').checked;
    draft.llm.language = get('cfgLanguage').value;
    setDirty(true);
    preview();
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const turns = get('cfgRetitleTurns').value.trim().split(/[,，\s]+/).map(Number);
    if (!turns.every(turn => Number.isInteger(turn) && turn > 0)) return toast('请用逗号分隔正整数轮次，例如 1, 3。');
    const llm = { ...draft.llm, baseUrl: get('cfgBaseUrl').value.trim(), model: get('cfgModel').value.trim(),
      retitleOnTurns: turns, customInstruction: get('cfgCustomInstr').value.trim() };
    if (!llm.baseUrl || !llm.model) return toast('请填写接口地址与模型名称。');
    const patch = { enabled: draft.enabled, agents: draft.agents, llm, prefixes: draft.prefixes, stallMinutes: stallMinutes.valueAsNumber };
    for (const key of Object.keys(choices)) patch[key] = draft[key];
    saving = true;
    updateSaveButton();
    try {
      const data = await api('/api/config', { method: 'POST', body: patch });
      onSaved();
      populate(data.config);
      toast('已保存，已有标题尚未改动。');
    } catch (error) { toast('保存失败，' + error.message); }
    finally { saving = false; updateSaveButton(); }
  });
  get('restyleConfig').onclick = () => previewExisting(agentSelect.value, 'restyle');
  get('regenerateConfig').onclick = () => previewExisting(agentSelect.value, 'backfill');
  get('outdatedConfig').onclick = () => previewExisting(agentSelect.value, 'outdated');
  async function loadConfigUI() {
    if (dirty) return;
    try {
      const data = await api('/api/config');
      if (!dirty) populate(data.config);
    } catch (error) {
      get('settingsLoad').textContent = '读取配置失败，' + error.message;
      get('settingsLoad').hidden = false;
    }
  }
  return { loadConfigUI, hasUnsavedSettings: () => dirty };
}
