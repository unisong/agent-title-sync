import { forAgent, validateProjectAliases, DEFAULT_TITLE_CHARS, MIN_TITLE_CHARS, MAX_TITLE_CHARS, DSH_TITLE_BYTES, PROVIDER_PRESETS } from './config.mjs';
import { resolveKeywordSeparator } from './keyword-separators.mjs';
import { composeTitle, runningTitle } from './title-utils.mjs';
import { generatedDisplay } from './naming.mjs';

const samples = {
  topic: ['连接池超时', '数据库连接池超时与重连', '数据库连接池高峰期超时与断线重连策略'],
  action: ['修复连接超时', '优化数据库连接池重连', '修复数据库连接池超时并验证高峰期重连'],
  question: ['为何连接超时？', '连接池为什么频繁超时？', '为什么高峰期数据库连接池会频繁超时？'],
  result: ['超时问题已修复', '连接池重连验证通过', '数据库连接池重连已通过高峰期压力测试'],
  natural: ['查查连接超时', '看看数据库为什么连不上', '排查高峰期数据库连不上和重试失败的原因'],
  keywords: ['数据库 • 排查超时', '数据库 • 修复连接池超时', '数据库 • 排查连接池超时并优化断线重连'],
  project: ['商城 · 重连', '商城 · 连接池超时修复', '商城后端 · 数据库连接池超时与重连策略'],
};

export function previewStyle(config, agent) {
  const scoped = forAgent(config, agent);
  const separator = scoped.titleStyle === 'keywords' ? resolveKeywordSeparator(scoped.keywordSeparator) : '·';
  if (!scoped.agents?.[agent]) scoped.agents = { ...scoped.agents, [agent]: {} };
  let aliasError = '';
  try { scoped.projectAliases = validateProjectAliases(config.projectAliases ?? []); }
  catch (error) {
    aliasError = error.message;
    scoped.projectAliases = [];
  }
  const aliasExamples = scoped.projectAliases.map(({ project }) => {
    const name = project.split(/[\\/]/).filter(Boolean).at(-1) || '项目';
    const example = `${name} ${separator} 修复连接池超时`;
    const result = generatedDisplay({ standard: example }, scoped, agent, 'running', project);
    if (!result.coreTitle) return '示例超出长度限制，请缩短简称。';
    return example === result.coreTitle ? `示例沿用原名 ${example}` : `${example} → ${result.coreTitle}`;
  });
  const unsupported = !['all', 'codex', 'claude', 'dsh'].includes(agent) ? '此客户端仅支持基础状态。'
    : agent === 'codex' && !config.agents.codex.reconcile ? '开启自动补齐遗漏状态后，Codex 才能在侧栏更新阶段。'
      : !config.enabled || config.agents?.[agent]?.enabled === false || scoped.protectionMode === 'manual'
        ? '自动更新已暂停。侧栏不会更新阶段和步数。' : '';
  const progress = unsupported ? undefined : { phase: 'test', completed: 2, total: 5 };
  const [short, standard, detailed] = samples[scoped.titleStyle] || samples.topic;
  const titles = { short, standard, detailed };
  const compact = scoped.titleStyle === 'keywords' ? { short: `库 ${separator} 重连`, standard: `数据库 ${separator} 重连` } : { short: '重连' };
  const visible = config.agents?.[agent]?.statusPrefix !== false;
  const byteLimit = agent === 'dsh' ? DSH_TITLE_BYTES : Infinity;
  const statuses = ['running', 'waiting', 'permission', 'review', 'done', 'error', 'interrupted', 'unknown'];
  const rows = statuses.map(status => {
    const title = generatedDisplay(titles, scoped, agent, status).coreTitle ||
      generatedDisplay(compact, scoped, agent, status).coreTitle || '';
    if (status === 'running' && visible) return { status, title: runningTitle(title, scoped, progress, byteLimit) };
    return { status, title: composeTitle(status, title, scoped, visible, true) };
  });
  rows.push({ status: 'locked', title: composeTitle('waiting', '【Atlas】  v2.3  联调记录', scoped, visible, true) });
  rows.push({ status: 'fullyLocked', title: 'FPGA · 验收！' });
  return { rows, unsupported, aliasExamples, aliasError };
}

export const settingsStyles = `
  #tab-config #settingsForm .settings-layout { grid-template-columns: minmax(0,1.12fr) minmax(0,.88fr); align-items: start; }
  #tab-config #settingsForm .preview-pane { position: sticky; top: 88px; }
  #tab-config #settingsForm .preset-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: 14px 0; }
  #tab-config #settingsForm .preset-card { min-width: 0; text-align: left; white-space: normal; display: grid; align-content: start; gap: 4px; padding: 11px; }
  #tab-config #settingsForm .preset-card strong { font-size: 13px; }
  #tab-config #settingsForm .preset-card span { color: var(--muted); font-size: 12px; line-height: 1.5; font-weight: 400; }
  #tab-config #settingsForm .preset-card[aria-pressed="true"] { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 16%, var(--surface)); }
  #tab-config #settingsForm .preset-status { min-height: 20px; }
  #tab-config #settingsForm .settings-disclosure { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border); }
  #tab-config #settingsForm .settings-disclosure > summary { width: fit-content; color: var(--text); font-weight: 500; cursor: pointer; }
  #tab-config #settingsForm .settings-disclosure[open] > summary { margin-bottom: 14px; }
  #tab-config #settingsForm .settings-group { padding: 12px 0; border-top: 1px solid var(--border); }
  #tab-config #settingsForm .settings-group:first-child { padding-top: 0; border-top: 0; }
  #tab-config #settingsForm .settings-group h3 { margin: 0 0 10px; font-size: 14px; }
  #tab-config #settingsForm .settings-group p { margin: 0 0 10px; }
  #tab-config #settingsForm :is(#testModelResult, #testFallbackModelResult) { white-space: pre-wrap; overflow-wrap: anywhere; }
  #tab-config #settingsForm .preview-pane { min-width: 0; }
  #tab-config #settingsForm .model-browser { display: grid; grid-template-columns: minmax(0,1fr) auto; gap: 8px; }
  #tab-config #settingsForm .model-browser input { min-width: 0; }
  #tab-config #settingsForm .model-browser select { grid-column: 1 / -1; width: 100%; min-height: 128px; }
  #tab-config #settingsForm .model-role { display: flex; gap: 8px; flex-wrap: wrap; }
  #tab-config #settingsForm .model-role input { flex: 1 1 170px; }
  #tab-config #settingsForm .provider-presets { display: flex; flex-wrap: wrap; gap: 6px; }
  @media (max-width: 900px) {
    #tab-config #settingsForm .settings-layout { grid-template-columns: minmax(0, 1fr); gap: 0; }
    #tab-config #settingsForm .preview-pane { position: static; }
  }
  @media (max-width: 600px) {
    #tab-config #settingsForm .preset-grid { grid-template-columns: minmax(0, 1fr); }
    #tab-config #settingsForm .preset-card { min-height: 0; }
    #tab-config #settingsForm .form-row { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  }
`;

export const settingsForm = `
  <form id="settingsForm" hidden>
    <div class="toolbar between settings-heading">
      <div><h2>标题与进度</h2><p class="note" id="settingsState" role="status">更改仅在保存后用于后续标题，现有标题不变。</p></div>
      <div class="switch-row">
        <label class="check"><input type="checkbox" id="cfgEnabled" /> 启用自动同步</label>
        <button type="button" onclick="switchTab('hooks')">管理客户端</button>
        <button class="primary" type="submit" id="saveConfig">保存设置</button>
      </div>
    </div>
    <div class="settings-layout">
      <div>
        <section class="card">
          <h2>全局样式</h2>
          <div class="preset-grid" role="group" aria-label="选择推荐标题效果">
            <button class="preset-card" type="button" data-title-preset="daily" aria-pressed="false"><strong>日常推荐</strong><span>项目加当前任务，显示执行阶段。</span></button>
            <button class="preset-card" type="button" data-title-preset="compact" aria-pressed="false"><strong>窄侧栏</strong><span>简洁标题，只显示状态标记。</span></button>
            <button class="preset-card" type="button" data-title-preset="quiet" aria-pressed="false"><strong>少打扰</strong><span>保留阶段，完成后隐藏标记。</span></button>
          </div>
          <p id="presetStatus" class="note preset-status" role="status"></p>
          <p id="protectionSummary" class="note"></p>
          <details class="settings-disclosure">
            <summary>调整标题与进度</summary>
            <div class="form-row"><label for="styleAgent">应用范围</label><select id="styleAgent"></select></div>
            <div id="scopeOptions" hidden>
              <div class="switch-row">
                <label class="check"><input id="agentEnabled" type="checkbox">启用客户端同步</label>
                <label class="check"><input id="agentAuto" type="checkbox">自动命名</label>
                <label class="check"><input id="agentStatus" type="checkbox">显示进度</label>
              </div>
              <div id="desktopOption" hidden>
                <label class="check"><input id="desktopSync" type="checkbox">提示助手同步 Codex 桌面侧栏</label>
                <p class="note">需要当前会话提供 codex_app.set_thread_title 工具并实际调用；此选项不能直接刷新客户端界面。</p>
                <label class="check"><input id="reconcile" type="checkbox">后台补齐进度和遗漏的首次摘要</label>
                <p class="note">核实来源后才会补算，最多重试 3 次，可能产生模型费用。</p>
              </div>
            </div>
            <div class="form-row"><label for="cfgTitleStyle">命名方式</label><select id="cfgTitleStyle"></select></div>
            <div class="form-row"><label for="cfgTitleLength">标题详略</label><select id="cfgTitleLength" aria-describedby="detailHint"></select></div>
            <p class="note" id="detailHint">简洁模式尽量精简，标准模式正常概括，详细模式补充关键背景。标题总字数上限统一设置。</p>
            <div class="form-row">
              <label for="cfgMaxChars">标题总字数上限</label>
              <div class="switch-row">
                <input type="number" required id="cfgMaxChars" min="${MIN_TITLE_CHARS}" max="${MAX_TITLE_CHARS}" value="${DEFAULT_TITLE_CHARS}" aria-describedby="limitHint" style="width:88px" />
                <span class="note">${MIN_TITLE_CHARS}–${MAX_TITLE_CHARS} 字，默认 ${DEFAULT_TITLE_CHARS} 字</span>
              </div>
            </div>
            <p class="note" id="limitHint">包含进度标记和空格。手动名称不裁剪。DeepSeek Harness 另限 UTF-8 字节数，默认 ${DSH_TITLE_BYTES} 字节。</p>
            <div class="form-row"><label for="cfgProgressMode">进度详略</label><select id="cfgProgressMode" aria-describedby="progressHint"></select></div>
            <p class="note" id="progressHint"></p>
            <div class="form-row"><label for="cfgPrefixStyle">进度标记</label><select id="cfgPrefixStyle"></select></div>
            <div class="form-row"><label for="cfgPosition">标记位置</label><select id="cfgPosition"></select></div>
            <div class="form-row"><label for="agentProtection">名称保护</label><select id="agentProtection"></select></div>
            <div id="customProgress" hidden>
              <p class="note">自定义进度标记，留空可隐藏该状态。</p>
              <div id="customFields"></div>
            </div>
          </details>
        </section>

        <details class="card settings-disclosure" id="llmSettings">
          <summary>AI 摘要模型</summary>
          <div class="settings-group">
            <label class="check"><input type="checkbox" id="cfgLlmEnabled" /> 启用 AI 摘要</label>
            <div class="form-row"><label for="cfgLanguage">目标语言</label><select id="cfgLanguage">
              <option value="zh-CN">简体中文</option><option value="ja">日本語</option>
              <option value="ko">한국어</option><option value="en">English</option>
            </select></div>
            <div class="form-row"><label>快捷预设</label>
              <div class="provider-presets" id="providerPresets" role="group" aria-label="接口快捷预设">
                <button type="button" class="sm" data-provider-preset="nebius" data-provider-url="${PROVIDER_PRESETS.nebius.baseUrl}" data-provider-model="${PROVIDER_PRESETS.nebius.model}" data-provider-label="Nebius Token Factory">Nebius Open Models</button>
                <button type="button" class="sm" data-provider-preset="ollama" data-provider-url="${PROVIDER_PRESETS.ollama.baseUrl}" data-provider-model="${PROVIDER_PRESETS.ollama.model}" data-provider-label="Ollama (Local)">Ollama 本地</button>
                <button type="button" class="sm" data-provider-preset="deepseek" data-provider-url="${PROVIDER_PRESETS.deepseek.baseUrl}" data-provider-model="${PROVIDER_PRESETS.deepseek.model}" data-provider-label="DeepSeek">DeepSeek</button>
                <button type="button" class="sm" data-provider-preset="openrouter" data-provider-url="${PROVIDER_PRESETS.openrouter.baseUrl}" data-provider-model="${PROVIDER_PRESETS.openrouter.model}" data-provider-label="OpenRouter">OpenRouter</button>
              </div>
            </div>
            <div class="form-row"><label for="cfgBaseUrl">接口地址</label><input type="text" id="cfgBaseUrl" placeholder="http://127.0.0.1:11434/v1" /></div>
            <div class="form-row"><label for="cfgApiKey">API 密钥（可选）</label><input type="password" id="cfgApiKey" autocomplete="off" placeholder="留空则保持已保存密钥或使用环境变量" /></div>
            <div class="form-row"><label for="modelTarget">列表选中后填入</label>
              <select id="modelTarget"><option value="primary">主模型</option><option value="fallback">备选模型</option></select>
            </div>
            <div class="form-row"><label for="modelSearch">可用模型</label>
              <div class="model-browser">
                <input type="search" id="modelSearch" aria-label="搜索可用模型" placeholder="按名称或 ID 搜索" autocomplete="off" />
                <button type="button" id="refreshModels">读取可用模型</button>
                <select id="availableModels" size="7" aria-label="可用模型列表"><option disabled>点「读取可用模型」查看已保存接口中的模型</option></select>
              </div>
            </div>
            <p id="modelListStatus" class="note" role="status" aria-live="polite"></p>
            <div class="form-row"><label for="cfgModel">主模型 ID</label>
              <div class="model-role"><input type="text" id="cfgModel" placeholder="可直接输入模型 ID" autocomplete="off" /><button type="button" id="testModel">测试主模型</button></div>
            </div>
            <p id="testModelResult" class="note" role="status" aria-live="polite"></p>
            <div class="form-row"><label for="cfgFallbackModel">备选模型 ID</label>
              <div class="model-role"><input type="text" id="cfgFallbackModel" placeholder="留空关闭备选" autocomplete="off" aria-describedby="fallbackHint modelError" /><button type="button" id="testFallbackModel">测试备选模型</button></div>
            </div>
            <p id="modelError" class="issue" role="status"></p>
            <p id="testFallbackModelResult" class="note" role="status" aria-live="polite"></p>
            <p class="note" id="fallbackHint">主模型失败时，用同一接口和密钥尝试一次备选模型。使用 Magpie 时，建议选另一个供应商的模型。</p>
            <p class="note">示例测试只调用所选模型，可能产生费用。</p>
            <div class="form-row"><label for="cfgRetitleTurns">自动更新轮次</label><input type="text" id="cfgRetitleTurns" placeholder="1, 3" /></div>
            <div class="form-row"><label for="cfgCustomInstr">额外命名要求</label><textarea id="cfgCustomInstr" rows="2" placeholder="例如，保留核心模块名称"></textarea></div>
          </div>
        </details>

        <details class="card settings-disclosure" id="advancedSettings">
          <summary>更多设置</summary>
          <section class="settings-group">
            <h3>关键词摘要分隔符</h3>
            <div class="form-row"><label for="cfgKeywordSeparator">分隔符</label><select id="cfgKeywordSeparator"></select></div>
            <p class="note">仅用于“关键词＋项目摘要”格式，默认使用中等圆点 •。选择后，旧标题可通过“仅调整标题样式”重排。</p>
          </section>
          <section class="settings-group">
            <h3>管理台运行时间</h3>
            <div class="form-row">
              <label for="cfgUiIdleMinutes">无活动自动退出</label>
              <div class="switch-row"><input type="number" required id="cfgUiIdleMinutes" min="0" max="1440" step="1" value="45" aria-describedby="uiIdleHint" style="width:88px" /><span class="note">分钟，填 0 始终运行</span></div>
            </div>
            <p class="note" id="uiIdleHint">默认 45 分钟。更改保存后生效；退出按钮仍可随时手动关闭管理台。</p>
          </section>
          <section class="settings-group">
            <h3>版本更新</h3>
            <label class="check"><input type="checkbox" id="cfgAutoCheckUpdates" aria-describedby="autoCheckHint" /> 打开管理台时自动检查更新</label>
            <p class="note" id="autoCheckHint">每天最多查询一次 GitHub 正式版。发现新版仅在页眉提示，由你决定是否安装。</p>
          </section>
          <section class="settings-group">
            <h3>项目简称</h3>
            <p class="note">所有客户端共用。按项目名或目录设置简称，只影响之后生成的标题。</p>
            <div class="toolbar"><button type="button" id="addProjectAlias">添加简称</button></div>
            <div id="projectAliases"></div>
            <template id="projectAliasRow">
              <div class="alias-row">
                <div class="toolbar" style="margin-bottom:4px">
                  <input type="text" data-key="project" required aria-label="项目名或绝对目录" placeholder="项目名或绝对目录" autocomplete="off" spellcheck="false" style="flex:2 1 170px">
                  <input type="text" data-key="alias" required aria-label="项目简称" placeholder="简称" autocomplete="off" spellcheck="false" style="flex:1 1 90px">
                  <button type="button" class="sm">移除</button>
                </div>
                <div class="note" style="margin-bottom:12px"></div>
              </div>
            </template>
            <div id="aliasError" class="issue" role="status"></div>
            <p class="note" id="aliasHint" hidden>保存后只影响未来生成的标题。</p>
          </section>
          <section class="settings-group">
            <h3>其他提醒与偏好</h3>
            <div class="form-row">
              <label for="cfgStallMinutes">疑似停滞提醒</label>
              <div class="switch-row"><input type="number" required id="cfgStallMinutes" min="0" max="1440" value="30" aria-describedby="stallHint" style="width:88px" /><span class="note">分钟，填 0 关闭</span></div>
            </div>
            <p class="note" id="stallHint">无活动超过设定时间后提醒检查，不会终止任务。</p>
            <label class="check"><input type="checkbox" id="cfgLearnPreferences">在本机学习手动改名</label>
            <p class="note">此项默认关闭，仅根据你的手动改名生成可选建议。</p>
            <div class="toolbar between"><span id="preferenceStats" class="note" role="status"></span><button type="button" class="sm danger" id="clearPreferences" disabled>清空学习数据</button></div>
            <div id="preferenceSuggestions"></div>
          </section>
        </details>
      </div>
      <aside class="card preview-pane">
        <div class="toolbar"><h2>侧栏预览</h2></div>
        <div class="form-row"><label for="previewAgent">预览客户端</label><select id="previewAgent" aria-label="预览客户端"></select></div>
        <label class="width-line" for="previewWidth">显示宽度 <input id="previewWidth" type="range" min="150" max="400" step="10" value="260"><output id="widthValue" for="previewWidth">260 px</output></label>
        <div id="previewRows"></div>
        <p class="notice" id="previewClip" role="status" hidden></p>
        <p id="previewNote" class="note">中文示例，只展示进行中、待验收和已完成。不会读取真实会话。</p>
      </aside>
    </div>
  </form>
  <div id="settingsLoad" class="empty" role="status">正在读取配置…</div>`;

export function mountSettings({ api, toast, confirmAction, updateGlobalBadge, onSaved, agents, presets }) {
  const get = id => document.getElementById(id);
  const form = get('settingsForm');
  const labels = { running: '进行中', waiting: '等回复', done: '已完成', error: '异常', permission: '待授权',
    review: '待验收', interrupted: '已中断', unknown: '未知状态', locked: '锁定正文', fullyLocked: '完全锁定' };
  const choices = {
    protectionMode: ['agentProtection', { strict: '严格保护', smart: '智能识别', 'status-only': '只更新进度', manual: '仅手动修改' }],
    titleLength: ['cfgTitleLength', { short: '简洁', standard: '标准', detailed: '详细' }],
    titleStyle: ['cfgTitleStyle', { topic: '主题', action: '动作', question: '提问', result: '结果', natural: '自然表达', keywords: '关键词＋项目摘要', project: '项目名' }],
    keywordSeparator: ['cfgKeywordSeparator', {
      '·': '· 小圆点', '‧': '‧ 中点', '•': '• 中等圆点（默认）', '●': '● 大圆点',
      '▪': '▪ 小方块', '›': '› 箭头', '│': '│ 竖线',
    }],
    prefixStyle: ['cfgPrefixStyle', { emoji: '表情符号', plain: '简洁符号', bracket: '中文标签', focus: '专注模式', off: '隐藏进度', custom: '自定义' }],
    progressMode: ['cfgProgressMode', { basic: '基础 · 仅状态', stage: '阶段 · 当前操作', detailed: '详细 · 阶段与完成步数' }],
    prefixPosition: ['cfgPosition', { prefix: '标题前', suffix: '标题后' }],
  };
  const toggles = { enabled: 'agentEnabled', autoRename: 'agentAuto', statusPrefix: 'agentStatus', desktopSync: 'desktopSync', reconcile: 'reconcile' };
  const presetFields = ['titleStyle', 'titleLength', 'progressMode', 'prefixStyle', 'prefixPosition'];
  const recommended = {
    daily: { titleStyle: 'keywords', titleLength: 'standard', progressMode: 'stage', prefixStyle: 'emoji', prefixPosition: 'prefix' },
    compact: { titleStyle: 'keywords', titleLength: 'short', progressMode: 'basic', prefixStyle: 'emoji', prefixPosition: 'prefix' },
    quiet: { titleStyle: 'keywords', titleLength: 'standard', progressMode: 'stage', prefixStyle: 'focus', prefixPosition: 'prefix' },
  };
  const presetLabels = { daily: '日常推荐', compact: '窄侧栏', quiet: '少打扰' };
  const protectionLabels = { strict: '严格保护', smart: '智能识别', 'status-only': '只更新进度', manual: '仅手动修改' };
  const agentSelect = get('styleAgent');
  const previewAgent = get('previewAgent');
  const maxChars = get('cfgMaxChars');
  const stallMinutes = get('cfgStallMinutes');
  const uiIdleMinutes = get('cfgUiIdleMinutes');
  const autoCheckUpdates = get('cfgAutoCheckUpdates');
  const aliases = get('projectAliases');
  const clearPreferences = get('clearPreferences');
  for (const [key, label] of Object.entries({ all: '全局默认', ...agents })) agentSelect.add(new Option(label, key));
  for (const [key, label] of Object.entries(agents)) {
    if (key !== 'all') previewAgent.add(new Option(label, key));
  }
  previewAgent.value = Object.hasOwn(agents, 'codex') ? 'codex' : previewAgent.options[0]?.value || 'all';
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
  let aliasError = '';
  let hadAliases = false;
  let preferenceRevision = 0;
  let clearingPreferences = false;
  let suggestions = [];
  let version = 0;
  let timer;
  let testingModel = false;
  let loadingModels = false;
  let availableModels = null;
  let savedBaseUrl = '';
  const modelInput = target => get(target === 'fallback' ? 'cfgFallbackModel' : 'cfgModel');
  const modelResult = target => get(target === 'fallback' ? 'testFallbackModelResult' : 'testModelResult');
  const duplicateModels = () => {
    const fallback = get('cfgFallbackModel').value.trim();
    return fallback !== '' && fallback.toLowerCase() === get('cfgModel').value.trim().toLowerCase();
  };
  const scope = () => agentSelect.value === 'all' ? draft : draft.agents[agentSelect.value];
  const selectedPreset = () => Object.keys(recommended).find(name => presetFields.every(field => draft[field] === recommended[name][field])) || '';
  const scopedConfig = agent => {
    const options = draft.agents?.[agent] || {};
    const merged = { ...draft };
    for (const field of Object.keys(choices)) merged[field] = options[field] ?? draft[field];
    merged.prefixes = merged.prefixStyle === 'custom'
      ? { ...draft.prefixes, ...(options.prefixStyle === 'custom' ? options.prefixes : {}) }
      : { ...(presets[merged.prefixStyle] || draft.prefixes) };
    return merged;
  };
  const previewScoped = () => scopedConfig(previewAgent.value);
  const hasClientOverride = agent => Object.keys(choices).some(field => draft.agents?.[agent]?.[field] != null && draft.agents[agent][field] !== draft[field]);

  function updatePresetState() {
    const match = selectedPreset();
    document.querySelectorAll('[data-title-preset]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.titlePreset === match));
    });
    get('presetStatus').hidden = Boolean(match);
    get('presetStatus').textContent = '当前为自定义组合。';
  }

  function updateProtectionSummary() {
    if (!draft) return;
    const protection = protectionLabels[previewScoped().protectionMode] || '自定义保护';
    get('protectionSummary').textContent = `${agents[previewAgent.value]} 使用「${protection}」。切换样式会保留保护规则和客户端单独设置。`;
  }

  function renderAvailableModels() {
    const list = get('availableModels');
    const target = get('modelTarget').value;
    const selectedModel = modelInput(target).value.trim();
    const otherModel = modelInput(target === 'fallback' ? 'primary' : 'fallback').value.trim();
    const query = get('modelSearch').value.trim().toLocaleLowerCase();
    if (!availableModels) return;
    const matches = availableModels.filter(model => !query || `${model.id} ${model.label}`.toLocaleLowerCase().includes(query));
    const options = matches.map(model => {
      const option = document.createElement('option');
      option.value = model.id;
      option.textContent = model.label === model.id ? model.id : `${model.label} · ${model.id}`;
      option.title = option.textContent;
      option.disabled = model.id.toLowerCase() === otherModel.toLowerCase();
      return option;
    });
    if (!options.length) {
      const option = document.createElement('option');
      option.disabled = true;
      option.textContent = '没有匹配的模型，可清空搜索或手动输入模型 ID。';
      options.push(option);
    }
    list.replaceChildren(...options);
    list.value = matches.some(model => model.id === selectedModel) ? selectedModel : '';
    get('modelListStatus').textContent = query
      ? `显示 ${matches.length} / ${availableModels.length} 个模型。清空搜索可滚动浏览完整列表。`
      : `已读取 ${availableModels.length} 个模型。`;
  }

  function updateModelControls() {
    const sameEndpoint = savedBaseUrl && get('cfgBaseUrl').value.trim() === savedBaseUrl;
    const primary = get('cfgModel').value.trim();
    const fallback = get('cfgFallbackModel').value.trim();
    get('testModel').disabled = testingModel || !sameEndpoint || !primary;
    get('testFallbackModel').disabled = testingModel || !sameEndpoint || !fallback || duplicateModels();
    get('availableModels').disabled = !sameEndpoint || loadingModels;
    get('refreshModels').disabled = loadingModels || !sameEndpoint;
    get('modelError').textContent = duplicateModels() ? '备选模型须与主模型不同' : '';
    if (!sameEndpoint) get('modelListStatus').textContent = '先保存新接口地址，再读取模型或测试。';
  }

  function updateSaveButton() {
    const modelReady = !get('cfgLlmEnabled').checked || Boolean(get('cfgBaseUrl').value.trim() && get('cfgModel').value.trim());
    const valid = maxChars.validity.valid && stallMinutes.validity.valid && uiIdleMinutes.validity.valid && !aliasError && modelReady && !duplicateModels();
    get('saveConfig').disabled = saving || !valid;
    get('settingsState').textContent = !uiIdleMinutes.validity.valid ? '管理台空闲退出时间请填 5–1440 分钟或 0'
      : !stallMinutes.validity.valid ? '停滞提醒请填 5–1440 分钟或 0'
      : !maxChars.validity.valid ? '请检查标题总字数上限' : aliasError ? '请检查项目简称' : dirty ? '尚未保存' : '';
    if (!modelReady && !saving) get('settingsState').textContent = '启用 AI 摘要时，请填写接口地址和模型名称。';
    else if (!dirty && !saving && valid) get('settingsState').textContent = '保存后仅影响后续标题；已有标题不会改变。';
  }
  const setDirty = value => {
    dirty = value;
    updateSaveButton();
  };

  function showAliasExamples(examples = [], error = '') {
    aliasError = error;
    get('aliasError').textContent = error;
    get('addProjectAlias').disabled = draft.projectAliases.length >= 100;
    get('aliasHint').hidden = !draft.projectAliases.length && !hadAliases;
    [...aliases.children].forEach((row, index) => {
      row.querySelector('.note').textContent = examples[index] || '';
    });
    updateSaveButton();
  }

  function aliasesChanged() {
    otherChanges = true;
    setDirty(true);
    const incomplete = draft.projectAliases.some(rule => !rule.project.trim() || !rule.alias.trim());
    showAliasExamples([], incomplete ? '请填写项目和简称，或移除未完成的规则。' : '');
    preview();
  }

  function appendAliasRow(rule) {
    const row = get('projectAliasRow').content.firstElementChild.cloneNode(true);
    for (const input of row.querySelectorAll('input')) {
      input.value = rule[input.dataset.key];
      input.oninput = () => {
        rule[input.dataset.key] = input.value;
        aliasesChanged();
      };
    }
    row.querySelector('button').onclick = () => {
      draft.projectAliases.splice(draft.projectAliases.indexOf(rule), 1);
      row.remove();
      aliasesChanged();
    };
    aliases.append(row);
    return row;
  }

  get('addProjectAlias').onclick = () => {
    const rule = { project: '', alias: '' };
    draft.projectAliases.push(rule);
    appendAliasRow(rule).querySelector('input').focus();
    aliasesChanged();
  };

  function showSuggestions() {
    const container = get('preferenceSuggestions');
    container.replaceChildren();
    for (const { field, value, reason } of suggestions) {
      if (!['titleLength', 'titleStyle'].includes(field) || !Object.hasOwn(choices[field][1], value)) continue;
      const setting = field === 'titleLength' ? '表达详略' : '命名风格';
      const label = setting + ' · ' + choices[field][1][value];
      const line = document.createElement('div');
      line.className = 'toolbar between';
      const explanation = document.createElement('span');
      explanation.className = 'note';
      explanation.textContent = reason;
      const button = document.createElement('button');
      button.type = 'button';
      button.disabled = draft[field] === value;
      button.textContent = (button.disabled ? '已选' : '采用') + '「' + label + '」';
      button.onclick = () => {
        draft[field] = value;
        otherChanges = true;
        setDirty(true);
        agentSelect.value = 'all';
        renderScope();
        showSuggestions();
        toast('已填入全局默认的「' + label + '」，可继续修改，保存配置后生效。');
      };
      const forget = document.createElement('button');
      forget.type = 'button';
      forget.className = 'sm';
      forget.textContent = '忘记此偏好';
      forget.setAttribute('aria-label', '忘记「' + label + '」偏好');
      forget.onclick = () => {
        if (confirmAction('删除「' + label + '」这项偏好统计？其他统计、标题和设置都会保留。')) loadPreferences(true, value);
      };
      line.append(explanation, button, forget);
      container.append(line);
    }
  }

  async function loadPreferences(clear = false, value) {
    if (clearingPreferences) return;
    clearingPreferences = clear;
    const request = ++preferenceRevision;
    const summary = get('preferenceStats');
    clearPreferences.disabled = true;
    suggestions = [];
    showSuggestions();
    try {
      const result = clear ? await api('/api/preferences/clear', { method: 'POST', body: { confirm: true, value } }) : await api('/api/preferences');
      if (request !== preferenceRevision || !get('settingsForm')) return;
      const stats = result.stats;
      suggestions = result.suggestions;
      const counts = ['已统计 ' + stats.samples + ' 个会话'];
      if (stats.samples) counts.push('缩短 ' + stats.shorter, '扩写 ' + stats.longer, '关键词分隔 ' + stats.keyword,
        '动作开头 ' + stats.action, '提问 ' + stats.question);
      summary.textContent = counts.join(' · ') + (stats.samples < 3 ? '。至少 3 个会话后可生成建议。' : suggestions.length ? '' : '。暂无新的调整建议。');
      clearPreferences.disabled = !stats.samples;
      showSuggestions();
      if (clear) toast(value ? '已删除这项偏好统计。' : '已清空学习数据，命名设置和标题历史未变。');
    } catch (error) {
      if (request !== preferenceRevision || !get('settingsForm')) return;
      summary.textContent = (clear ? '清空学习数据失败，' : '读取学习数据失败，') + error.message;
      clearPreferences.disabled = !clear;
    } finally {
      if (clear) clearingPreferences = false;
    }
  }

  clearPreferences.onclick = () => {
    if (confirmAction('立即清空本机的命名偏好统计？此操作无法撤销。标题历史、当前设置和学习开关都将保留。')) loadPreferences(true);
  };

  function resizePreview() {
    const width = get('previewWidth').value;
    get('widthValue').textContent = `${width} px`;
    get('previewRows').style.setProperty('--sample-width', `${width}px`);
    showClipping();
  }

  function showClipping() {
    if (!draft) return;
    const scoped = previewScoped();
    const clientConfig = draft.agents?.[previewAgent.value] || {};
    const titles = [...get('previewRows').querySelectorAll('div > span:last-child')].slice(0, 8);
    const warning = get('previewClip');
    warning.hidden = !titles.some(title => title.clientWidth && title.scrollWidth > title.clientWidth);
    const suffix = scoped.prefixPosition === 'suffix' && scoped.prefixStyle !== 'off' && clientConfig.statusPrefix !== false;
    warning.textContent = suffix ? '当前宽度可能遮住进度标记。可改放标题前，或选择更短的标题。' : '部分标题显示不全。将鼠标停在标题上可查看全文。';
  }
  new ResizeObserver(showClipping).observe(get('previewRows'));

  function preview() {
    const revision = ++version;
    clearTimeout(timer);
    const agent = previewAgent.value;
    const scoped = previewScoped();
    const clientConfig = draft.agents?.[agent] || {};
    const editing = agentSelect.value === 'all' ? draft : scopedConfig(agentSelect.value);
    get('customProgress').hidden = scope().prefixStyle !== 'custom';
    const style = scoped.prefixStyle;
    const hidden = editing.prefixStyle === 'off' || (agentSelect.value !== 'all' && scope().statusPrefix === false);
    const silentRunning = editing.prefixStyle === 'custom' && !editing.prefixes.running;
    get('cfgPosition').disabled = hidden;
    get('cfgProgressMode').disabled = hidden || silentRunning;
    get('progressHint').textContent = hidden ? '已隐藏进度，侧栏仅显示标题正文。'
      : silentRunning ? '进行中标记为空，侧栏不会显示阶段或步数。'
        : '客户端提供执行记录时可显示阶段。仅在有明确计划时显示已完成步数和总数。';
    timer = setTimeout(async () => {
      try {
        const result = await api('/api/style-preview', { method: 'POST', body: { config: draft, agent } });
        if (revision !== version || !get('settingsForm')) return;
        showAliasExamples(result.aliasExamples, result.aliasError);
        updateProtectionSummary();
        if (result.unsupported && !hidden && !silentRunning) {
          if (agentSelect.value !== 'all' && agentSelect.value === agent) {
            get('cfgProgressMode').disabled = true;
            get('progressHint').textContent = result.unsupported;
          }
        }
        const container = get('previewRows');
        container.replaceChildren();
        for (const row of result.rows.filter(row => ['running', 'review', 'done'].includes(row.status))) {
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
        if (style === 'focus' && clientConfig.statusPrefix !== false) {
          notes.push('少打扰模式会隐藏已完成、已中断和未知状态的标记。');
        }
        if (result.unsupported) notes.push(result.unsupported);
        if (result.rows.some(row => !row.title)) notes.push('部分示例放不下，可缩短进度标记或调高标题总字数上限。');
        if (hasClientOverride(agent)) notes.push('此客户端有单独的规则，预览显示的是该客户端实际效果。推荐设置只调整全局默认。');
        get('previewNote').textContent = notes.join(' ') || '中文示例，不会读取或修改真实会话。';
      } catch (error) {
        if (revision === version && get('previewNote')) get('previewNote').textContent = '预览失败，' + error.message;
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
    updatePresetState();
    updateProtectionSummary();
    preview();
  }

  function resetModelList() {
    availableModels = null;
    get('availableModels').replaceChildren(Object.assign(document.createElement('option'), {
      disabled: true,
      textContent: '接口地址已更改，请重新读取模型列表。',
    }));
    get('modelSearch').value = '';
    get('modelListStatus').textContent = '';
    get('modelTarget').value = 'primary';
  }

  function populate(config) {
    const nextBaseUrl = config.llm.baseUrl || '';
    if (draft && savedBaseUrl !== nextBaseUrl) resetModelList();
    draft = config;
    draft.projectAliases ??= [];
    savedBaseUrl = nextBaseUrl;
    hadAliases = draft.projectAliases.length > 0;
    aliases.replaceChildren();
    draft.projectAliases.forEach(appendAliasRow);
    get('cfgLearnPreferences').checked = draft.learnPreferences === true;
    get('cfgEnabled').checked = draft.enabled;
    get('cfgLlmEnabled').checked = draft.llm.enabled;
    get('cfgLanguage').value = draft.llm.language;
    get('cfgBaseUrl').value = draft.llm.baseUrl;
    get('cfgApiKey').value = '';
    get('cfgModel').value = draft.llm.model;
    get('cfgFallbackModel').value = draft.llm.fallbackModel || '';
    get('testModelResult').textContent = '';
    get('testFallbackModelResult').textContent = '';
    renderAvailableModels();
    savedMaxChars = draft.llm.maxTitleChars ?? Number(maxChars.defaultValue);
    maxChars.value = savedMaxChars;
    stallMinutes.value = draft.stallMinutes ?? Number(stallMinutes.defaultValue);
    stallMinutes.setCustomValidity('');
    uiIdleMinutes.value = draft.ui?.idleShutdownMinutes ?? Number(uiIdleMinutes.defaultValue);
    uiIdleMinutes.setCustomValidity('');
    autoCheckUpdates.checked = draft.ui?.autoCheckUpdates === true;
    get('cfgRetitleTurns').value = draft.llm.retitleOnTurns.join(', ');
    get('cfgCustomInstr').value = draft.llm.customInstruction;
    otherChanges = false;
    setDirty(false);
    updatePresetState();
    updateModelControls();
    showAliasExamples();
    loadPreferences();
    resizePreview();
    renderScope();
    form.hidden = false;
    get('settingsLoad').hidden = true;
    updateGlobalBadge(draft);
  }

  document.querySelectorAll('[data-title-preset]').forEach(button => {
    button.addEventListener('click', () => {
      Object.assign(draft, recommended[button.dataset.titlePreset]);
      draft.prefixes = { ...presets[draft.prefixStyle] };
      showSuggestions();
      otherChanges = true;
      agentSelect.value = 'all';
      setDirty(true);
      renderScope();
      toast(`已选择「${presetLabels[button.dataset.titlePreset]}」，保存后生效。`);
    });
  });

  document.querySelectorAll('[data-provider-preset]').forEach(button => {
    button.addEventListener('click', () => {
      get('cfgBaseUrl').value = button.dataset.providerUrl || '';
      get('cfgModel').value = button.dataset.providerModel || '';
      get('cfgBaseUrl').dispatchEvent(new Event('input', { bubbles: true }));
      toast(`已填入 ${button.dataset.providerLabel || button.dataset.providerPreset} 预设，保存设置后生效。`);
    });
  });

  previewAgent.addEventListener('change', () => {
    updateProtectionSummary();
    preview();
  });

  get('modelSearch').addEventListener('input', renderAvailableModels);
  get('modelSearch').addEventListener('keydown', event => {
    if (event.key === 'Enter') event.preventDefault();
  });
  get('modelTarget').addEventListener('change', renderAvailableModels);
  for (const target of ['primary', 'fallback']) {
    modelInput(target).addEventListener('focus', () => {
      if (get('modelTarget').value === target) return;
      get('modelTarget').value = target;
      renderAvailableModels();
    });
  }
  get('availableModels').addEventListener('change', event => {
    if (!availableModels?.some(model => model.id === event.target.value)) return;
    const input = modelInput(get('modelTarget').value);
    input.value = event.target.value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  get('refreshModels').addEventListener('click', async () => {
    if (loadingModels || !savedBaseUrl) return;
    loadingModels = true;
    const endpoint = savedBaseUrl;
    updateModelControls();
    const status = get('modelListStatus');
    status.textContent = '正在读取当前已保存接口的可用模型…';
    try {
      const result = await api('/api/models', { signal: AbortSignal.timeout(30000) });
      if (endpoint !== savedBaseUrl || endpoint !== get('cfgBaseUrl').value.trim()) return;
      availableModels = result.models.map(({ id, label }) => ({ id, label: label || id }));
      renderAvailableModels();
      if (!availableModels.length) status.textContent = '接口未返回模型 ID；仍可手动输入模型名称。';
    } catch (error) {
      if (endpoint === savedBaseUrl) status.textContent = `读取模型失败，${error.message}。可手动输入模型 ID。`;
    } finally {
      loadingModels = false;
      updateModelControls();
    }
  });

  async function testSelectedModel(target) {
    const button = get(target === 'fallback' ? 'testFallbackModel' : 'testModel');
    if (testingModel || button.disabled) return;
    testingModel = true;
    updateModelControls();
    const resultNode = modelResult(target);
    const baseUrl = savedBaseUrl;
    const model = modelInput(target).value.trim();
    const stillSelected = () => baseUrl === savedBaseUrl && baseUrl === get('cfgBaseUrl').value.trim() && model === modelInput(target).value.trim();
    resultNode.textContent = '正在用示例文本测试模型…';
    resultNode.className = 'note';
    try {
      const result = await api('/api/test-llm', { method: 'POST', body: { baseUrl, model }, signal: AbortSignal.timeout(65000) });
      if (!stillSelected()) return;
      const check = value => value === undefined ? '未检验' : value ? '通过' : '未通过';
      const samples = result.schemaOk && result.sampleTitles
        ? ['简洁 · ' + (result.sampleTitles.short || '无可用候选'), '标准 · ' + (result.sampleTitles.standard || '无可用候选'), '详细 · ' + (result.sampleTitles.detailed || '无可用候选')]
        : [];
      const lines = [
        `连接${check(result.transportOk)} · 格式${check(result.schemaOk)} · 主题${check(result.topicOk)} · ${result.latencyMs ?? '?'} ms`,
        result.error,
        /^HTTP (?:401|403)$/.test(result.error) && '请检查接口密钥、供应商登录状态和模型权限。',
        ...samples,
      ].filter(Boolean);
      resultNode.replaceChildren(...lines.map(line => document.createTextNode(line + '\n')));
      resultNode.className = result.ok ? 'success' : 'issue';
    } catch (error) {
      if (!stillSelected()) return;
      resultNode.textContent = `测试失败：${error.message}`;
      resultNode.className = 'issue';
    } finally {
      testingModel = false;
      updateModelControls();
    }
  }

  get('testModel').addEventListener('click', () => testSelectedModel('primary'));
  get('testFallbackModel').addEventListener('click', () => testSelectedModel('fallback'));

  form.addEventListener('input', event => {
    const input = event.target;
    if (aliases.contains(input)) return;
    if (input === agentSelect) {
      if (agentSelect.value !== 'all') previewAgent.value = agentSelect.value;
      return renderScope();
    }
    if (input.id === 'previewAgent' || input.id === 'modelSearch' || input.id === 'availableModels' || input.id === 'modelTarget') return;
    if (input.id === 'previewWidth') return resizePreview();
    if (input.id === 'cfgBaseUrl') {
      if (input.value.trim() !== savedBaseUrl) {
        get('cfgFallbackModel').value = '';
        resetModelList();
      } else if (availableModels) renderAvailableModels();
      else get('modelListStatus').textContent = '';
    }
    if (input === maxChars || input === stallMinutes || input === uiIdleMinutes || input === autoCheckUpdates) {
      const minutes = stallMinutes.valueAsNumber;
      const idleMinutes = uiIdleMinutes.valueAsNumber;
      stallMinutes.setCustomValidity(minutes > 0 && minutes < 5 ? '请输入 5–1440 分钟，或输入 0 关闭。' : '');
      uiIdleMinutes.setCustomValidity(idleMinutes > 0 && idleMinutes < 5 ? '请输入 5–1440 分钟，或输入 0 始终运行。' : '');
      setDirty(otherChanges || !maxChars.validity.valid || maxChars.valueAsNumber !== savedMaxChars ||
        !stallMinutes.validity.valid || minutes !== draft.stallMinutes ||
        !uiIdleMinutes.validity.valid || idleMinutes !== draft.ui?.idleShutdownMinutes ||
        autoCheckUpdates.checked !== (draft.ui?.autoCheckUpdates === true));
      if (input !== maxChars) return;
      if (!input.validity.valid) return;
      draft.llm.maxTitleChars = input.valueAsNumber;
      return preview();
    }
    if (input.id === 'cfgApiKey') {
      otherChanges = true;
      return setDirty(true);
    }
    otherChanges = true;
    if (input.id === 'cfgLearnPreferences') {
      draft.learnPreferences = input.checked;
      return setDirty(true);
    }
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
    if (availableModels && input === modelInput(get('modelTarget').value)) get('availableModels').value = input.value.trim();
    if (['cfgBaseUrl', 'cfgModel'].includes(input.id)) get('testModelResult').textContent = '';
    if (['cfgBaseUrl', 'cfgFallbackModel'].includes(input.id)) get('testFallbackModelResult').textContent = '';
    if (input.id === 'cfgTitleStyle' || input.id === 'cfgTitleLength') showSuggestions();
    updateModelControls();
    updatePresetState();
    setDirty(true);
    preview();
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || aliasError) return;
    const turns = get('cfgRetitleTurns').value.trim().split(/[,，\s]+/).map(Number);
    if (!turns.every(turn => Number.isInteger(turn) && turn > 0)) return toast('请用逗号分隔正整数轮次，例如 1, 3。');
    const llm = { ...draft.llm, baseUrl: get('cfgBaseUrl').value.trim() || draft.llm.baseUrl, model: get('cfgModel').value.trim() || draft.llm.model,
      fallbackModel: get('cfgFallbackModel').value.trim(),
      retitleOnTurns: turns, customInstruction: get('cfgCustomInstr').value.trim() };
    const nextApiKey = get('cfgApiKey').value.trim();
    if (nextApiKey) llm.apiKey = nextApiKey;
    if (llm.enabled && (!get('cfgBaseUrl').value.trim() || !get('cfgModel').value.trim())) return toast('启用 AI 摘要时，请填写接口地址与模型名称。');
    if (duplicateModels()) return toast('备选模型须与主模型不同');
    const patch = { enabled: draft.enabled, agents: draft.agents, llm, prefixes: draft.prefixes, stallMinutes: stallMinutes.valueAsNumber,
      ui: { ...draft.ui, idleShutdownMinutes: uiIdleMinutes.valueAsNumber, autoCheckUpdates: autoCheckUpdates.checked },
      projectAliases: draft.projectAliases, learnPreferences: draft.learnPreferences === true };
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
  async function loadConfigUI() {
    if (dirty) return loadPreferences();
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
