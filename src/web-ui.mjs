import fs from 'node:fs';
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import {
  SUPPORTED_AGENTS,
  AGENT_LABELS,
  UI_INFO_PATH,
  loadConfig,
  updateConfig,
  readEventLogs,
  atomicWriteJson,
  ensureDataDirs,
} from './config.mjs';
import {
  listAllSessions,
  renameSession,
  lockSession,
  regenerateSingleSession,
  backfillSessions,
  ensureRunnerShim,
} from './engine.mjs';
import { getVerifiedHooksStatus, installHooks, uninstallHooks } from './hooks-installer.mjs';
import { testLlmConnection } from './llm.mjs';
import { pingEndpoint as pingAgy } from './adapters/antigravity.mjs';

function openBrowserUrl(url) {
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', '', url], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();
  } else if (process.platform === 'darwin') {
    execFile('open', [url]);
  } else {
    execFile('xdg-open', [url]);
  }
}

export async function findRunningUi() {
  if (!fs.existsSync(UI_INFO_PATH)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(UI_INFO_PATH, 'utf8'));
    if (!info?.url) return null;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1200);
    try {
      const resp = await fetch(`${info.url}/api/ping`, { signal: ctrl.signal });
      if (resp.ok) return info;
    } finally {
      clearTimeout(t);
    }
  } catch {}
  return null;
}

/**
 * Detached zero-console UI starter (for MCP tool `title_open_ui` or scripts).
 * Uses WMI Win32_Process.Create on Windows when available so Job Objects cannot kill it.
 */
export async function launchUiDetached({ openBrowser = true } = {}) {
  const existing = await findRunningUi();
  if (existing) {
    if (openBrowser) openBrowserUrl(existing.url);
    return { ok: true, alreadyRunning: true, url: existing.url, pid: existing.pid };
  }
  const shim = ensureRunnerShim();
  const cfg = loadConfig();
  const port = cfg.ui?.port || 38425;
  const openFlag = openBrowser ? '' : ' --no-open';

  if (process.platform === 'win32') {
    const cmdLine = `"${process.execPath}" --no-warnings "${shim}" ui --port ${port}${openFlag}`;
    const psQuote = (v) => `'${String(v).replace(/'/g, "''")}'`;
    const psScript = [
      '$startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
      `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuote(cmdLine)}; ProcessStartupInformation = $startup } | Out-Null`,
    ].join('; ');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    await new Promise((resolve) => {
      const p = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
        windowsHide: true,
        stdio: 'ignore',
      });
      p.on('close', () => resolve());
      p.on('error', () => resolve());
    });
  } else {
    const args = ['--no-warnings', shim, 'ui', '--port', String(port)];
    if (!openBrowser) args.push('--no-open');
    const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
    child.unref();
  }

  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const running = await findRunningUi();
    if (running) return { ok: true, alreadyRunning: false, url: running.url, pid: running.pid };
  }
  return { ok: false, error: 'Web 管理面板启动超时，请检查端口占用或日志' };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const HTML_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Agent Title Sync · 本地多 Agent 会话标题管理台</title>
<style>
  :root {
    --bg: #0f1115;
    --surface: #171a21;
    --surface-2: #1f242e;
    --border: #2a303d;
    --text: #e6ebf5;
    --muted: #93a0b8;
    --accent: #4c8dff;
    --accent-hover: #679eff;
    --ok: #2ecc71;
    --warn: #f1c40f;
    --err: #ff6b6b;
    --radius: 10px;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", sans-serif;
    background: var(--bg);
    color: var(--text);
    font-size: 14px;
    line-height: 1.5;
  }
  .wrap { max-width: 1220px; margin: 0 auto; padding: 20px 24px 48px; }
  header {
    display: flex; align-items: center; justify-content: space-between;
    gap: 16px; padding-bottom: 16px; border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }
  .brand h1 { margin: 0; font-size: 19px; font-weight: 600; letter-spacing: -0.01em; }
  .brand p { margin: 3px 0 0; color: var(--muted); font-size: 12.5px; }
  .header-actions { display: flex; align-items: center; gap: 10px; }
  .tabs { display: flex; gap: 6px; margin: 18px 0 16px; border-bottom: 1px solid var(--border); padding-bottom: 10px; flex-wrap: wrap; }
  .tab {
    background: transparent; color: var(--muted); border: 1px solid transparent;
    padding: 7px 14px; border-radius: 8px; cursor: pointer; font-size: 13.5px; font-weight: 500;
  }
  .tab:hover { color: var(--text); background: var(--surface); }
  .tab.active { background: var(--surface-2); color: var(--text); border-color: var(--border); }
  .panel { display: none; }
  .panel.active { display: block; }
  .card {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: var(--radius); padding: 16px; margin-bottom: 14px;
  }
  .toolbar { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-bottom: 14px; }
  input[type="text"], input[type="number"], select, textarea {
    background: var(--bg); color: var(--text); border: 1px solid var(--border);
    border-radius: 7px; padding: 7px 10px; font-size: 13.5px; font-family: inherit;
  }
  input:focus, select:focus, textarea:focus { outline: none; border-color: var(--accent); }
  button {
    background: var(--surface-2); color: var(--text); border: 1px solid var(--border);
    border-radius: 7px; padding: 7px 13px; cursor: pointer; font-size: 13px; font-weight: 500;
  }
  button:hover { border-color: #465066; background: #262c38; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.primary:hover { background: var(--accent-hover); }
  button.danger { color: #ff9c9c; border-color: #5a2a2a; }
  button.danger:hover { background: #3a1d1d; }
  button.sm { padding: 4px 9px; font-size: 12px; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 10px 10px; border-bottom: 1px solid var(--border); vertical-align: middle; }
  th { color: var(--muted); font-weight: 500; font-size: 12.5px; white-space: nowrap; }
  tr:hover td { background: rgba(255,255,255,0.02); }
  .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; color: var(--muted); }
  .pill {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 2px 8px; border-radius: 999px; font-size: 12px;
    background: var(--surface-2); border: 1px solid var(--border); white-space: nowrap;
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
  .dot.ok { background: var(--ok); }
  .dot.warn { background: var(--warn); }
  .dot.err { background: var(--err); }
  .dot.muted { background: #647087; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(310px, 1fr)); gap: 12px; }
  .form-row { display: grid; grid-template-columns: 180px 1fr; gap: 12px; align-items: center; margin-bottom: 12px; }
  .form-row label { color: var(--muted); font-size: 13px; }
  .title-cell { max-width: 440px; }
  .title-main { font-weight: 500; word-break: break-word; }
  .title-sub { font-size: 12px; color: var(--muted); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 420px; }
  .actions-cell { display: flex; gap: 5px; flex-wrap: nowrap; }
  .toast {
    position: fixed; right: 20px; bottom: 20px; background: #232a37;
    border: 1px solid var(--accent); color: var(--text); padding: 10px 16px;
    border-radius: 8px; font-size: 13px; opacity: 0; pointer-events: none; transition: opacity .2s;
    max-width: 420px; z-index: 99;
  }
  .toast.show { opacity: 1; }
  .empty { text-align: center; padding: 36px; color: var(--muted); }
  .switch-row { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
  .check { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
  @media (max-width: 720px) {
    .form-row { grid-template-columns: 1fr; gap: 4px; }
  }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <h1>Agent Title Sync</h1>
      <p>统一管理 Claude Code · Codex · Antigravity · OpenCode · Cursor · Gemini CLI · DeepSeek Harness · WorkBuddy 会话标题与状态</p>
    </div>
    <div class="header-actions">
      <span id="globalBadge" class="pill"><span class="dot muted"></span><span>加载中...</span></span>
      <button onclick="refreshAll()">刷新</button>
      <button class="danger" onclick="shutdownPanel()">退出面板</button>
    </div>
  </header>

  <nav class="tabs">
    <button class="tab active" data-tab="sessions" onclick="switchTab('sessions')">会话总览</button>
    <button class="tab" data-tab="hooks" onclick="switchTab('hooks')">钩子与连通性</button>
    <button class="tab" data-tab="config" onclick="switchTab('config')">规则与模型</button>
    <button class="tab" data-tab="backfill" onclick="switchTab('backfill')">旧标题清洗 &amp; 日志</button>
  </nav>

  <!-- Tab 1: Sessions -->
  <section id="tab-sessions" class="panel active">
    <div class="card">
      <div class="toolbar">
        <select id="fAgent" onchange="loadSessions()">
          <option value="all">全部 Agent</option>
          <option value="claude">Claude Code</option>
          <option value="codex">OpenAI Codex</option>
          <option value="antigravity">Antigravity</option>
          <option value="opencode">OpenCode</option>
          <option value="cursor">Cursor</option>
          <option value="gemini">Gemini CLI</option>
          <option value="dsh">DeepSeek Harness</option>
          <option value="workbuddy">WorkBuddy / CodeBuddy</option>
        </select>
        <select id="fStatus" onchange="loadSessions()">
          <option value="all">全部状态</option>
          <option value="running">⏳ 进行中</option>
          <option value="waiting">⏸️ 待确认</option>
          <option value="done">✅ 已完成</option>
          <option value="error">❌ 异常/中断</option>
          <option value="untagged">未标记</option>
        </select>
        <input id="fQuery" type="text" placeholder="搜索标题、目录或会话 ID..." style="flex:1;min-width:200px" onkeydown="if(event.key==='Enter')loadSessions()" />
        <button class="primary" onclick="loadSessions()">查询</button>
      </div>
      <div id="offlineBanner" style="display:none;margin-bottom:12px;padding:10px 14px;border-radius:8px;background:#2b2314;border:1px solid #8a6d28;color:#f5d580;font-size:13px"></div>
      <div style="overflow-x:auto">
        <table>
          <thead>
            <tr>
              <th>Agent</th>
              <th>当前标题 / 工作目录</th>
              <th>状态</th>
              <th>更新时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody id="sessionsBody">
            <tr><td colspan="5" class="empty">正在读取各 Agent 会话...</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>

  <!-- Tab 2: Hooks & Health -->
  <section id="tab-hooks" class="panel">
    <div class="card">
      <div class="toolbar" style="justify-content:space-between;margin-bottom:10px">
        <div>
          <strong>摘要模型与本地接口连通性</strong>
          <span id="llmInfo" class="mono" style="margin-left:10px"></span>
        </div>
        <div style="display:flex;gap:8px">
          <button onclick="testLlm()">测试摘要模型</button>
          <button class="primary" onclick="manageHooks('install','all')">全部挂载/修复 Hooks</button>
          <button class="danger" onclick="manageHooks('uninstall','all')">全部卸载 Hooks</button>
        </div>
      </div>
      <div id="healthResult" class="mono"></div>
    </div>
    <div id="hooksGrid" class="grid"></div>
  </section>

  <!-- Tab 3: Config -->
  <section id="tab-config" class="panel">
    <div class="card">
      <div class="form-row">
        <label>全局总开关</label>
        <label class="check"><input type="checkbox" id="cfgEnabled" /> 启用所有 Agent 自动标题与状态同步</label>
      </div>
      <div class="form-row">
        <label>状态前缀风格</label>
        <select id="cfgPrefixStyle" style="max-width:280px">
          <option value="emoji">Emoji（⏳ / ⏸️ / ✅ / ❌）</option>
          <option value="bracket">中文标签（[进行中] / [待确认] / [已完成] / [异常]）</option>
        </select>
      </div>
      <div class="form-row">
        <label>后台摘要开关</label>
        <label class="check"><input type="checkbox" id="cfgLlmEnabled" /> 使用 LLM 生成纯中文标题与判断完成状态</label>
      </div>
      <div class="form-row">
        <label>标题目标语言</label>
        <select id="cfgLanguage" style="max-width:280px">
          <option value="zh-CN">简体中文（zh-CN）</option>
          <option value="ja">日本語（ja）</option>
          <option value="ko">한국어（ko）</option>
          <option value="en">English（en）</option>
        </select>
      </div>
      <div class="form-row">
        <label>OpenAI 兼容接口地址</label>
        <input type="text" id="cfgBaseUrl" placeholder="http://127.0.0.1:11434/v1" />
      </div>
      <div class="form-row">
        <label>首选摘要模型</label>
        <input type="text" id="cfgModel" placeholder="qwen2.5:3b / deepseek-chat / gpt-4o-mini" />
      </div>
      <div class="form-row">
        <label>标题最大汉字数</label>
        <input type="number" id="cfgMaxChars" min="8" max="36" style="max-width:120px" />
      </div>
      <div class="form-row">
        <label>自动重算轮次</label>
        <input type="text" id="cfgRetitleTurns" placeholder="1, 3" style="max-width:200px" />
      </div>
      <div class="form-row">
        <label>额外命名要求（可选）</label>
        <textarea id="cfgCustomInstr" rows="2" placeholder="例如：保留核心模块名，不要出现项目路径"></textarea>
      </div>
      <div class="form-row">
        <label>分 Agent 开关</label>
        <div id="agentToggles" style="display:flex;flex-direction:column;gap:8px"></div>
      </div>
      <div style="margin-top:16px;display:flex;gap:10px">
        <button class="primary" onclick="saveConfigForm()">保存配置（立即生效）</button>
      </div>
    </div>
  </section>

  <!-- Tab 4: Backfill & Logs -->
  <section id="tab-backfill" class="panel">
    <div class="card">
      <div class="toolbar">
        <select id="bfAgent">
          <option value="all">全部 Agent</option>
          <option value="claude">Claude Code</option>
          <option value="codex">OpenAI Codex</option>
          <option value="antigravity">Antigravity</option>
          <option value="opencode">OpenCode</option>
          <option value="cursor">Cursor</option>
          <option value="gemini">Gemini CLI</option>
          <option value="dsh">DeepSeek Harness</option>
          <option value="workbuddy">WorkBuddy / CodeBuddy</option>
        </select>
        <input id="bfLimit" type="number" value="10" min="1" max="40" style="width:86px" title="单次清洗上限" />
        <label class="check"><input type="checkbox" id="bfOnlyNeeds" checked /> 仅处理英文/乱码/未标记状态的会话</label>
        <button class="primary" id="btnPreviewBf" onclick="previewBackfill()">预览清洗方案</button>
        <button id="btnApplyBf" onclick="applyBackfill()" disabled>确认写入选中项</button>
      </div>
      <div id="bfContainer" class="empty">点击「预览清洗方案」生成新旧标题对照表，确认后再写入。</div>
    </div>
    <div class="card">
      <div class="toolbar" style="justify-content:space-between;margin-bottom:8px">
        <strong>最近改名与状态事件日志</strong>
        <button class="sm" onclick="loadLogs()">刷新日志</button>
      </div>
      <div id="logsContainer" class="mono" style="max-height:320px;overflow:auto;white-space:pre-wrap"></div>
    </div>
  </section>
</div>
<div id="toast" class="toast"></div>

<script>
const AGENT_NAMES = {
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  gemini: 'Gemini CLI',
  dsh: 'DeepSeek Harness',
  workbuddy: 'WorkBuddy / CodeBuddy',
};
const STATUS_LABELS = { running:'⏳ 进行中', waiting:'⏸️ 待确认', done:'✅ 已完成', error:'❌ 异常', untagged:'未标记' };
let currentConfig = null;
let bfPreviewItems = [];

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 3200);
}

async function api(path, opts = {}) {
  const resp = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
  return data;
}

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function fmtTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return (d.getMonth()+1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function switchTab(name) {
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
  if (name === 'hooks') loadHooks();
  if (name === 'config') loadConfigUI();
  if (name === 'backfill') loadLogs();
}

async function loadSessions() {
  const agent = document.getElementById('fAgent').value;
  const status = document.getElementById('fStatus').value;
  const query = document.getElementById('fQuery').value;
  const tbody = document.getElementById('sessionsBody');
  tbody.innerHTML = '<tr><td colspan="5" class="empty">加载中...</td></tr>';
  try {
    const qs = new URLSearchParams({ agent, status, query, limit: '100' });
    const data = await api('/api/sessions?' + qs);
    const offlineRows = (data.sessions || []).filter(s => s.offline);
    const banner = document.getElementById('offlineBanner');
    if (offlineRows.length > 0) {
      banner.style.display = 'block';
      banner.textContent = 'Antigravity 当前离线，显示的是本地缓存标题。启动 Antigravity 后点击刷新即可重新连接。';
    } else {
      banner.style.display = 'none';
    }
    if (!data.sessions.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="empty">没有匹配的会话记录</td></tr>';
      return;
    }
    tbody.innerHTML = data.sessions.map(s => {
      const sidShort = s.id.length > 14 ? s.id.slice(0, 12) + '…' : s.id;
      const lockIcon = s.locked ? '🔒' : '🔓';
      const offlineBadge = s.offline ? ' <span class="pill" style="color:#f1c40f;border-color:#6e5b1e;font-size:11px">离线缓存</span>' : '';
      const encodedCore = encodeURIComponent(s.coreTitle || s.title || '').replace(/'/g, '%27');
      return \`<tr>
        <td><span class="pill">\${esc(s.agentLabel)}</span>\${offlineBadge}</td>
        <td class="title-cell">
          <div class="title-main">\${esc(s.title || '(无标题)')}</div>
          <div class="title-sub" title="\${esc(s.cwd || s.id)}">\${esc(s.cwd || sidShort)}</div>
        </td>
        <td>
          <select class="sm" onchange="quickStatus('\${esc(s.agent)}','\${esc(s.id)}',this.value)" style="padding:3px 6px;font-size:12px">
            <option value="running" \${s.status==='running'?'selected':''}>⏳ 进行中</option>
            <option value="waiting" \${s.status==='waiting'?'selected':''}>⏸️ 待确认</option>
            <option value="done" \${s.status==='done'?'selected':''}>✅ 已完成</option>
            <option value="error" \${s.status==='error'?'selected':''}>❌ 异常</option>
            <option value="none" \${s.status==='untagged'?'selected':''}>无前缀</option>
          </select>
        </td>
        <td class="mono">\${fmtTime(s.updatedAt)}</td>
        <td>
          <div class="actions-cell">
            <button class="sm" onclick="promptRename('\${esc(s.agent)}','\${esc(s.id)}',decodeURIComponent('\${encodedCore}'))">改名</button>
            <button class="sm" \${s.locked?'disabled title="请先解锁标题"':''} onclick="regenOne('\${esc(s.agent)}','\${esc(s.id)}',this)">AI重算</button>
            <button class="sm" title="\${s.locked?'已锁定文字，点击解锁':'未锁定，点击锁定防覆盖'}" onclick="toggleLock('\${esc(s.agent)}','\${esc(s.id)}',\${!s.locked})">\${lockIcon}</button>
          </div>
        </td>
      </tr>\`;
    }).join('');
  } catch (e) {
    tbody.innerHTML = \`<tr><td colspan="5" class="empty">加载失败：\${esc(e.message)}</td></tr>\`;
  }
}

async function promptRename(agent, id, currentCore) {
  const next = prompt('输入新名称。保存后将锁定文字，只更新状态图标。', currentCore);
  if (next === null || !next.trim()) return;
  try {
    const res = await api('/api/sessions/rename', { method: 'POST', body: { agent, sessionId: id, title: next.trim(), lock: true } });
    toast(res.ok ? ('已更新：' + res.title) : ('写入失败：' + res.error));
    loadSessions();
  } catch (e) { toast('失败：' + e.message); }
}

async function quickStatus(agent, id, status) {
  try {
    const res = await api('/api/sessions/rename', { method: 'POST', body: { agent, sessionId: id, status } });
    toast(res.ok ? ('状态已切换：' + res.title) : ('切换失败：' + res.error));
    loadSessions();
  } catch (e) { toast('失败：' + e.message); }
}

async function toggleLock(agent, id, locked) {
  try {
    await api('/api/sessions/lock', { method: 'POST', body: { agent, sessionId: id, locked } });
    toast(locked ? '已锁定标题文字（仅自动更新状态图标）' : '已解除标题锁定');
    loadSessions();
  } catch (e) { toast('失败：' + e.message); }
}

async function regenOne(agent, id, btn) {
  btn.disabled = true; btn.textContent = '生成中…';
  try {
    const res = await api('/api/sessions/regenerate', { method: 'POST', body: { agent, sessionId: id } });
    toast(res.ok ? ('已重算：' + res.newTitle) : ('重算失败：' + res.error));
    loadSessions();
  } catch (e) { toast('失败：' + e.message); }
  finally { btn.disabled = false; btn.textContent = 'AI重算'; }
}

async function loadHooks() {
  try {
    const data = await api('/api/status');
    currentConfig = data.config;
    updateGlobalBadge(data.config);
    document.getElementById('llmInfo').textContent = (data.config.llm.baseUrl || '') + ' · ' + (data.config.llm.model || '');
    const agyNote = data.agy?.ok
      ? ('Antigravity 本地 RPC 已连接 (' + data.agy.address + ')')
      : ('Antigravity 本地 RPC 离线，请启动 Antigravity 后刷新。');
    document.getElementById('healthResult').textContent = agyNote;

    const grid = document.getElementById('hooksGrid');
    grid.innerHTML = Object.values(data.hooks).map(h => {
      const dotCls = h.status === 'installed' ? 'ok' : ['partial','unverified','untrusted'].includes(h.status) ? 'warn' : h.status === 'unavailable' ? 'muted' : 'err';
      const stText = { installed:'已挂载', partial:'部分挂载', untrusted:'待信任', unverified:'未核实', not_installed:'未挂载', unavailable:'未检测到客户端', disabled:'已禁用', error:'配置异常' }[h.status] || h.status;
      return \`<div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <strong>\${esc(h.label)}</strong>
          <span class="pill"><span class="dot \${dotCls}"></span>\${stText}</span>
        </div>
        <div class="mono" style="word-break:break-all;margin-bottom:10px">\${esc(h.path || '')}</div>
        \${h.detail ? '<div style="margin-bottom:10px">' + esc(h.detail) + '</div>' : ''}
        <div style="display:flex;gap:8px">
          <button class="sm primary" onclick="manageHooks('install','\${esc(h.agent)}')">挂载 / 修复</button>
          <button class="sm danger" onclick="manageHooks('uninstall','\${esc(h.agent)}')">卸载</button>
        </div>
      </div>\`;
    }).join('');
  } catch (e) { toast('读取状态失败：' + e.message); }
}

async function manageHooks(action, agent) {
  try {
    await api('/api/hooks', { method: 'POST', body: { action, agent } });
    toast((action === 'install' ? '已写入钩子配置：' : '已卸载 ') + (agent === 'all' ? '全部 Agent' : AGENT_NAMES[agent]));
    loadHooks();
  } catch (e) { toast('操作失败：' + e.message); }
}

async function testLlm() {
  const el = document.getElementById('healthResult');
  el.textContent = '正在测试摘要模型连接...';
  try {
    const r = await api('/api/test-llm', { method: 'POST' });
    el.textContent = r.ok
      ? \`✅ 模型连通正常 (\${r.model}, \${r.latencyMs}ms) → 示例输出：\${r.sampleTitle} [\${r.sampleState}]\`
      : \`❌ 调用失败 (\${r.model})：\${r.error || '未知错误'}\`;
  } catch (e) { el.textContent = '❌ 测试异常：' + e.message; }
}

async function loadConfigUI() {
  const data = await api('/api/config');
  currentConfig = data.config;
  updateGlobalBadge(currentConfig);
  document.getElementById('cfgEnabled').checked = !!currentConfig.enabled;
  document.getElementById('cfgPrefixStyle').value = currentConfig.prefixStyle || 'emoji';
  document.getElementById('cfgLlmEnabled').checked = !!currentConfig.llm.enabled;
  document.getElementById('cfgLanguage').value = currentConfig.llm.language || 'zh-CN';
  document.getElementById('cfgBaseUrl').value = currentConfig.llm.baseUrl || '';
  document.getElementById('cfgModel').value = currentConfig.llm.model || '';
  document.getElementById('cfgMaxChars').value = currentConfig.llm.maxTitleChars || 22;
  document.getElementById('cfgRetitleTurns').value = (currentConfig.llm.retitleOnTurns || [1,3]).join(', ');
  document.getElementById('cfgCustomInstr').value = currentConfig.llm.customInstruction || '';

  const box = document.getElementById('agentToggles');
  box.innerHTML = Object.entries(AGENT_NAMES).map(([k, label]) => {
    const a = currentConfig.agents[k] || {};
    return \`<div class="switch-row">
      <strong style="width:140px">\${label}</strong>
      <label class="check"><input type="checkbox" data-ag="\${k}" data-field="enabled" \${a.enabled?'checked':''}/> 启用</label>
      <label class="check"><input type="checkbox" data-ag="\${k}" data-field="autoRename" \${a.autoRename?'checked':''}/> 自动中文改名</label>
      <label class="check"><input type="checkbox" data-ag="\${k}" data-field="statusPrefix" \${a.statusPrefix?'checked':''}/> 状态前缀</label>
      \${k === 'codex' ? \`<label class="check" title="向当前桌面会话提供同步提示，每轮开始和结束时可各调用一次查询和改名工具"><input type="checkbox" data-ag="codex" data-field="desktopSync" \${a.desktopSync?'checked':''}/> 桌面侧栏同步（额外工具调用）</label>\` : ''}
    </div>\`;
  }).join('');
}

async function saveConfigForm() {
  const agents = {};
  document.querySelectorAll('#agentToggles input[data-ag]').forEach(inp => {
    const ag = inp.dataset.ag;
    if (!agents[ag]) agents[ag] = {};
    agents[ag][inp.dataset.field] = inp.checked;
  });
  const turns = document.getElementById('cfgRetitleTurns').value
    .split(/[,，\\s]+/).map(n => parseInt(n, 10)).filter(n => Number.isFinite(n) && n > 0);
  const patch = {
    enabled: document.getElementById('cfgEnabled').checked,
    prefixStyle: document.getElementById('cfgPrefixStyle').value,
    llm: {
      enabled: document.getElementById('cfgLlmEnabled').checked,
      language: document.getElementById('cfgLanguage').value,
      baseUrl: document.getElementById('cfgBaseUrl').value.trim(),
      model: document.getElementById('cfgModel').value.trim(),
      maxTitleChars: parseInt(document.getElementById('cfgMaxChars').value, 10) || 22,
      retitleOnTurns: turns.length ? turns : [1, 3],
      customInstruction: document.getElementById('cfgCustomInstr').value.trim(),
    },
    agents,
  };
  try {
    const data = await api('/api/config', { method: 'POST', body: patch });
    currentConfig = data.config;
    updateGlobalBadge(currentConfig);
    toast('配置已保存，所有 Agent Hook 立即生效');
  } catch (e) { toast('保存失败：' + e.message); }
}

async function previewBackfill() {
  const btn = document.getElementById('btnPreviewBf');
  const applyBtn = document.getElementById('btnApplyBf');
  const box = document.getElementById('bfContainer');
  btn.disabled = true; btn.textContent = '生成预览中...';
  applyBtn.disabled = true;
  box.innerHTML = '<div class="empty">正在调用摘要模型生成对照预览，请稍候...</div>';
  try {
    const res = await api('/api/backfill', {
      method: 'POST',
      body: {
        agent: document.getElementById('bfAgent').value,
        limit: parseInt(document.getElementById('bfLimit').value, 10) || 10,
        onlyNeedsFix: document.getElementById('bfOnlyNeeds').checked,
        dryRun: true,
      },
    });
    bfPreviewItems = (res.items || []).filter(item => item.ok && !item.skipped && item.newTitle);
    if (!bfPreviewItems.length) {
      box.innerHTML = '<div class="empty">没有需要清洗的历史会话标题。</div>';
      return;
    }
    box.innerHTML = \`<table><thead><tr>
      <th><input type="checkbox" checked onchange="document.querySelectorAll('.bf-chk').forEach(c=>c.checked=this.checked)"/></th>
      <th>Agent</th><th>原标题</th><th>新中文标题（预览）</th>
    </tr></thead><tbody>\` + bfPreviewItems.map((it, i) => \`<tr>
      <td><input type="checkbox" class="bf-chk" data-idx="\${i}" checked /></td>
      <td><span class="pill">\${esc(AGENT_NAMES[it.agent] || it.agent)}</span></td>
      <td class="mono">\${esc(it.oldTitle || '(空)')}</td>
      <td><strong>\${esc(it.newTitle)}</strong></td>
    </tr>\`).join('') + '</tbody></table>';
    applyBtn.disabled = false;
  } catch (e) {
    box.innerHTML = '<div class="empty">预览失败：' + esc(e.message) + '</div>';
  } finally {
    btn.disabled = false; btn.textContent = '预览清洗方案';
  }
}

async function applyBackfill() {
  const selected = [];
  document.querySelectorAll('.bf-chk:checked').forEach(c => {
    const it = bfPreviewItems[parseInt(c.dataset.idx, 10)];
    if (it) selected.push(it);
  });
  if (!selected.length) return toast('请至少勾选一条会话');
  const btn = document.getElementById('btnApplyBf');
  btn.disabled = true; btn.textContent = '写入中...';
  let ok = 0;
  for (const it of selected) {
    try {
      const r = await api('/api/sessions/rename', {
        method: 'POST',
        body: { agent: it.agent, sessionId: it.sessionId, title: it.newTitle, status: it.status, lock: false, expectedTitle: it.expectedTitle ?? it.oldTitle },
      });
      if (r.ok) ok++;
    } catch {}
  }
  toast(\`已完成批量写回：\${ok} / \${selected.length} 条\`);
  btn.textContent = '确认写入选中项';
  loadLogs();
  loadSessions();
}

async function loadLogs() {
  const box = document.getElementById('logsContainer');
  try {
    const data = await api('/api/logs?limit=60');
    if (!data.logs.length) { box.textContent = '(暂无事件日志)'; return; }
    box.textContent = data.logs.map(l =>
      \`[\${(l.ts||'').replace('T',' ').slice(0,19)}] [\${l.agent||'-'}] \${l.event||l.action||''} → \${l.title||''} \${l.ok===false ? ('ERR: '+l.error) : ''} \${l.latencyMs ? '('+l.latencyMs+'ms)' : ''}\`
    ).join('\\n');
  } catch (e) { box.textContent = '加载日志失败：' + e.message; }
}

function updateGlobalBadge(cfg) {
  const b = document.getElementById('globalBadge');
  b.innerHTML = cfg.enabled
    ? '<span class="dot ok"></span><span>自动同步已开启</span>'
    : '<span class="dot warn"></span><span>已全局暂停</span>';
}

async function shutdownPanel() {
  if (!confirm('关闭后仅退出本地管理网页，不影响各 Agent 后台 Hooks 运行。确定退出？')) return;
  try { await api('/api/shutdown', { method: 'POST' }); } catch {}
  document.body.innerHTML = '<div style="padding:60px;text-align:center;color:#93a0b8">管理面板已退出，可关闭此标签页。各 Agent Hooks 仍在后台正常运行。</div>';
}

async function refreshAll() {
  const data = await api('/api/config');
  updateGlobalBadge(data.config);
  loadSessions();
}

refreshAll();
</script>
</body>
</html>`;

export async function startWebUi({ port, openBrowser = true } = {}) {
  ensureDataDirs();
  const cfg = loadConfig();
  const host = cfg.ui?.host || '127.0.0.1';
  const desiredPort = Number(port || cfg.ui?.port || 38425);
  const idleMs = Math.max(5, Number(cfg.ui?.idleShutdownMinutes || 45)) * 60 * 1000;

  // Reuse already-running Web UI instance instead of spawning a duplicate server on a random port
  const existing = await findRunningUi();
  if (existing && (!port || Number(existing.port) === desiredPort)) {
    if (openBrowser) openBrowserUrl(existing.url);
    return { url: existing.url, port: existing.port, server: null, alreadyRunning: true };
  }

  let lastActivity = Date.now();
  let server;

  const cleanupInfo = () => {
    try {
      if (fs.existsSync(UI_INFO_PATH)) {
        const cur = JSON.parse(fs.readFileSync(UI_INFO_PATH, 'utf8'));
        if (cur?.pid === process.pid) fs.unlinkSync(UI_INFO_PATH);
      }
    } catch {}
  };

  server = http.createServer(async (req, res) => {
    lastActivity = Date.now();
    const u = new URL(req.url || '/', `http://${host}`);
    const pathname = u.pathname;

    try {
      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(HTML_PAGE);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/ping') {
        return sendJson(res, 200, { ok: true, pid: process.pid });
      }
      if (req.method === 'GET' && pathname === '/api/config') {
        return sendJson(res, 200, { config: loadConfig() });
      }
      if (req.method === 'POST' && pathname === '/api/config') {
        const patch = await readJsonBody(req);
        return sendJson(res, 200, { config: updateConfig(patch) });
      }
      if (req.method === 'GET' && pathname === '/api/status') {
        const [hooks, agy] = await Promise.all([
          getVerifiedHooksStatus('all'),
          pingAgy(),
        ]);
        return sendJson(res, 200, { config: loadConfig(), hooks, agy });
      }
      if (req.method === 'POST' && pathname === '/api/hooks') {
        const body = await readJsonBody(req);
        const result =
          body.action === 'uninstall'
            ? uninstallHooks(body.agent || 'all')
            : installHooks(body.agent || 'all');
        return sendJson(res, 200, { ok: true, result });
      }
      if (req.method === 'POST' && pathname === '/api/test-llm') {
        const result = await testLlmConnection(loadConfig());
        return sendJson(res, 200, result);
      }
      if (req.method === 'GET' && pathname === '/api/sessions') {
        const sessions = await listAllSessions({
          agent: u.searchParams.get('agent') || 'all',
          status: u.searchParams.get('status') || 'all',
          query: u.searchParams.get('query') || '',
          limit: Number(u.searchParams.get('limit') || 40),
        });
        return sendJson(res, 200, { sessions });
      }
      if (req.method === 'POST' && pathname === '/api/sessions/rename') {
        const b = await readJsonBody(req);
        const r = await renameSession(b.agent, b.sessionId, b.title, { status: b.status, lock: b.lock, expectedTitle: b.expectedTitle });
        return sendJson(res, 200, r);
      }
      if (req.method === 'POST' && pathname === '/api/sessions/lock') {
        const b = await readJsonBody(req);
        const r = await lockSession(b.agent, b.sessionId, b.locked);
        return sendJson(res, 200, r);
      }
      if (req.method === 'POST' && pathname === '/api/sessions/regenerate') {
        const b = await readJsonBody(req);
        const r = await regenerateSingleSession(b.agent, b.sessionId, { apply: true });
        return sendJson(res, 200, r);
      }
      if (req.method === 'POST' && pathname === '/api/backfill') {
        const b = await readJsonBody(req);
        const r = await backfillSessions({
          agent: b.agent || 'all',
          limit: Number(b.limit || 10),
          dryRun: b.dryRun !== false,
          onlyNeedsFix: b.onlyNeedsFix !== false,
          sessionIds: b.sessionIds,
        });
        return sendJson(res, 200, r);
      }
      if (req.method === 'GET' && pathname === '/api/logs') {
        const limit = Number(u.searchParams.get('limit') || 60);
        return sendJson(res, 200, { logs: readEventLogs(limit) });
      }
      if (req.method === 'POST' && pathname === '/api/shutdown') {
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          cleanupInfo();
          server.close(() => process.exit(0));
          process.exit(0);
        }, 150);
        return;
      }
      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      sendJson(res, 500, { error: String(err?.message || err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        server.listen(0, host, resolve);
      } else {
        reject(err);
      }
    });
    server.listen(desiredPort, host, resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : desiredPort;
  const url = `http://${host}:${actualPort}`;
  atomicWriteJson(UI_INFO_PATH, { url, port: actualPort, pid: process.pid, startedAt: new Date().toISOString() });

  const idleTimer = setInterval(() => {
    if (Date.now() - lastActivity > idleMs) {
      cleanupInfo();
      clearInterval(idleTimer);
      server.close(() => process.exit(0));
    }
  }, 60 * 1000);
  idleTimer.unref();

  process.on('SIGINT', () => { cleanupInfo(); process.exit(0); });
  process.on('SIGTERM', () => { cleanupInfo(); process.exit(0); });

  if (openBrowser) openBrowserUrl(url);
  return { url, port: actualPort, server };
}
