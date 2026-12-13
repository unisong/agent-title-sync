import fs from 'node:fs';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import {
  AGENT_LABELS,
  PREFIX_PRESETS,
  UI_INFO_PATH,
  loadConfig,
  publicConfig,
  updateConfig,
  readEventLogs,
  clearPreferenceStats,
  atomicWriteJson,
  ensureDataDirs,
} from './config.mjs';
import {
  listSessionPage,
  getSessionHistory,
  restoreSessionTitle,
  applyDuplicateSuggestion,
  renameSession,
  lockSession,
  regenerateSingleSession,
  backfillSessions,
  scanOutdatedTitles,
  applyBackfillPreview,
  restyleSessions,
  restoreSnapshot,
  getSyncHealth,
  reconcileCodex,
  startReconciliation,
  ensureRunnerShim,
} from './engine.mjs';
import { getVerifiedHooksStatus, installHooks, uninstallHooks } from './hooks-installer.mjs';
import { testLlmConnection } from './llm.mjs';
import { pingEndpoint as pingAgy } from './adapters/antigravity.mjs';
import { settingsForm, mountSettings, previewStyle } from './web-settings.mjs';
import { preferenceSummary } from './naming.mjs';
import { titleDialog, mountTitleDialog } from './web-history.mjs';
import { openTitlePreviews, previewKey, writable } from './web-previews.mjs';
import { PACKAGE_VERSION, readLocalVersion } from './version.mjs';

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

function remember(map, value) {
  if (map.size >= 16) map.delete(map.keys().next().value);
  const key = randomUUID();
  map.set(key, value);
  return key;
}

const attentionLabels = { attention: '需要我处理', permission: '待授权', waiting: '待选择', review: '待验收', error: '执行失败', stalled: '疑似停滞' };

const renderPage = pageVersion => `<!doctype html>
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
    --accent: #3068cc;
    --accent-hover: #356fdb;
    --ok: #2ecc71;
    --warn: #f1c40f;
    --err: #ff6b6b;
    --radius: 12px;
    color-scheme: dark;
    accent-color: #77adff;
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
  [hidden] { display: none !important; }
  .wrap { max-width: 1220px; margin: 0 auto; padding: 20px 24px 48px; }
  h2 { margin: 0; font-size: 16px; font-weight: 600; }
  .note, .hint { color: var(--muted); font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
  p.note:last-child { margin-bottom: 0; }
  .issue { color: #ffadab; white-space: pre-wrap; overflow-wrap: anywhere; }
  .success { color: #7ad99d; }
  .notice { color: #efd08a; }
  .between { justify-content: space-between; }
  .results { white-space: pre-wrap; overflow-wrap: anywhere; }
  ::selection { color: #fff; background: #2255a4; }
  :focus-visible { outline: 2px solid #82b3ff !important; outline-offset: 2px; }
  header {
    display: flex; align-items: center; justify-content: space-between;
    gap: 16px; padding-bottom: 16px; border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }
  .brand h1 { margin: 0; font-size: 19px; font-weight: 600; letter-spacing: -0.01em; }
  .brand p { margin: 3px 0 0; color: var(--muted); font-size: 12.5px; }
  .header-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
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
  input, select, textarea { min-width: 0; max-width: 100%; }
  input:focus, select:focus, textarea:focus { border-color: #82b3ff; }
  input::placeholder, textarea::placeholder { color: #8895ab; }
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
  button:disabled, select:disabled { opacity: 0.55; cursor: not-allowed; }
  button:active:not(:disabled) { background: #244980; }
  .table-wrap { overflow-x: auto; }
  .table-wrap td { overflow-wrap: anywhere; }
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
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr)); column-gap: 14px; }
  .form-row { display: grid; grid-template-columns: 150px minmax(0, 1fr); gap: 12px; align-items: center; margin-bottom: 12px; }
  .form-row label { color: var(--muted); font-size: 13px; }
  .title-cell { min-width: 220px; max-width: 420px; }
  .title-main { font-weight: 500; overflow-wrap: anywhere; white-space: pre-wrap; }
  .title-sub { font-size: 12px; color: var(--muted); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: min(400px,28vw); }
  .actions-cell { display: flex; gap: 6px; align-items: center; white-space: nowrap; }
  .actions-cell select, .status-picker { padding: 4px 6px; font-size: 12px; }
  #attentionFilters { gap: 4px; margin: -2px 0 8px; border-bottom: 1px solid var(--border); padding-bottom: 12px; }
  #attentionFilters button { background: transparent; color: var(--muted); border-color: transparent; padding: 5px 9px; }
  #attentionFilters button:first-child { color: var(--text); font-weight: 600; }
  #attentionFilters button:hover { color: var(--text); background: var(--surface-2); }
  #attentionFilters button[aria-pressed="true"] { color: #dceaff; background: #1f3553; border-color: #4676b3; }
  #attentionFilters span { font-variant-numeric: tabular-nums; }
  #sessionRefreshState { margin-left: auto; font-size: 12px; }
  .task-detail { margin-top: 3px; font-size: 12.5px; overflow-wrap: anywhere; }
  .task-phase { color: #9cc5ff; }
  .sessions-table .mono { white-space: nowrap; }
  .duplicate-detail button { margin-left: 6px; }
  .duplicate-detail .title-main { color: #b3d1ff; }
  #titleDialog { width: min(600px, calc(100% - 24px)); max-height: 90dvh; border: 1px solid var(--border); border-radius: var(--radius); padding: 18px; background: var(--surface); color: var(--text); }
  #titleDialog[open] { display: flex; flex-direction: column; gap: 10px; }
  #titleDialog::backdrop { background: rgb(0 0 0 / 55%); }
  #titleDialog .toolbar { margin: 4px 0 0; justify-content: flex-end; gap: 8px; }
  #titleDialog .check { margin-right: auto; font-size: 13px; }
  #titleContext { margin-top: -6px; max-height: 3.2em; overflow-y: auto; }
  .title-comparison { padding: 10px 12px; background: var(--bg); border-radius: 8px; max-height: 20dvh; overflow-y: auto; }
  #historyPanel { overflow-y: auto; overscroll-behavior: contain; min-height: min(100px, 24dvh); }
  .history-entry { padding: 10px; border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 10px; }
  .history-entry .title-main { display: block; margin-top: 2px; }
  .history-entry input { margin: 0; flex: none; }
  .history-entry:has(:enabled) { cursor: pointer; }
  .history-entry:has(:enabled):hover { background: var(--surface-2); }
  .history-entry:has(:checked) { background: #1f3553; }
  #historyMore { display: block; margin: 12px auto 0; }
  .pager { display: flex; align-items: center; gap: 10px; margin-top: 14px; flex-wrap: wrap; font-variant-numeric: tabular-nums; }
  #pageSummary { flex: 1; }
  #bfContainer { max-height: 54vh; overflow: auto; }
  #bfContainer th { position: sticky; top: 0; background: var(--surface); }
  #bfContainer td:nth-child(n+3) { min-width: 165px; white-space: pre-wrap; }
  #bfContainer .comparison { table-layout: fixed; min-width: 740px; }
  .comparison th:first-child { width: 42px; }
  .comparison th:nth-child(2) { width: 17%; }
  .comparison th:last-child { width: 22%; }
  .comparison td:nth-child(4) { font-weight: 500; }
  .comparison td:last-child .note { font-size: 12px; line-height: 1.45; }
  .comparison td:nth-child(2) { word-break: normal; }
  #outdatedSummary { flex: 1 1 250px; }
  #outdatedActions { margin-bottom: 8px; }
  #outdatedInfo { margin-bottom: 10px; }
  #outdatedActions select { max-width: 100%; }
  .batch-actions { margin-top: 14px; margin-bottom: 0; }
  .settings-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 0.94fr); gap: 16px; align-items: start; }
  #scopeOptions { border-bottom: 1px solid var(--border); padding-bottom: 12px; margin-bottom: 14px; }
  #desktopOption { display: grid; gap: 8px; margin-top: 10px; }
  #customFields { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 18px; }
  #customFields label, .width-line { display: flex; align-items: center; gap: 10px; color: var(--muted); font-size: 13px; }
  #customFields label input, .width-line input { flex: 1; }
  .width-line output { font-variant-numeric: tabular-nums; color: var(--text); }
  .preview-pane { position: sticky; top: 16px; }
  #previewRows { margin-top: 16px; }
  #previewRows > div { display: grid; grid-template-columns: 68px minmax(0,1fr); align-items: center; gap: 12px; min-height: 36px; }
  #previewRows > div:nth-child(9) { border-top: 1px solid var(--border); padding-top: 10px; margin-top: 10px; }
  #previewRows span:first-child { color: var(--muted); font-size: 13px; }
  #previewRows span:last-child { width: min(100%, var(--sample-width)); padding: 5px 10px; background: var(--bg); white-space: pre; overflow: hidden; text-overflow: ellipsis; }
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
  @media (min-width: 960px) and (min-height: 640px) {
    #settingsForm > .toolbar { position: sticky; top: 0; z-index: 2; padding: 10px 0; background: var(--bg); border-bottom: 1px solid var(--border); }
    #settingsForm .preview-pane { top: 76px; }
    #settingsForm :is(input, select, textarea, button) { scroll-margin-top: 84px; }
  }
  @media (max-width: 900px) {
    .settings-layout { grid-template-columns: minmax(0, 1fr); gap: 0; }
    .preview-pane { position: static; }
    .sessions-table thead { display: none; }
    .sessions-table tr { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; border-bottom: 1px solid var(--border); padding: 14px 0; }
    .sessions-table td { display: block; padding: 0; border: 0; }
    .sessions-table .title-cell { order: -1; flex-basis: 100%; width: 100%; max-width: 100%; }
    .title-sub { max-width: calc(100vw - 100px); }
    .sessions-table .actions-cell { flex-wrap: wrap; }
  }
  @media (max-width: 720px) {
    .wrap { padding: 16px 12px 32px; }
    .tab { padding: 6px 9px; }
    .card { padding: 14px; }
    .toast { left: 12px; right: 12px; bottom: 12px; }
    .form-row { grid-template-columns: 1fr; gap: 4px; }
    #titleDialog { padding: 12px; }
    #titleDialog .check { width: 100%; }
    #customFields { grid-template-columns: minmax(0, 1fr); }
  }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <h1>Agent Title Sync</h1>
      <p>${pageVersion.version === 'unknown' ? '版本未知' : 'v' + pageVersion.version}${pageVersion.fingerprint ? ' · ' + pageVersion.fingerprint : ''} · <span id="versionStatus" role="status">正在核对本地版本…</span></p>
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
    <button class="tab" data-tab="backfill" onclick="switchTab('backfill')">批量修复与日志</button>
  </nav>

  <!-- Tab 1: Sessions -->
  <section id="tab-sessions" class="panel active">
    <div class="card">
      <div class="toolbar">
        <select id="fAgent" aria-label="筛选客户端" onchange="loadSessions(0)">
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
        <select id="fStatus" aria-label="筛选进度" onchange="selectAttention('')">
          <option value="all">全部状态</option>
          <option value="attention" hidden id="activeAttention">需要我处理</option>
          <option value="running">⏳ 进行中</option>
          <option value="waiting">⏸️ 待确认</option>
          <option value="permission">🔐 待授权</option>
          <option value="review">📋 待验收</option>
          <option value="done">✅ 已完成</option>
          <option value="error">❌ 异常/中断</option>
          <option value="interrupted">⏹️ 已中断</option>
          <option value="unknown">⚪ 未知状态</option>
          <option value="untagged">未标记</option>
        </select>
        <input id="fQuery" type="text" aria-label="搜索标题、目录或会话 ID" placeholder="搜索标题、目录或会话 ID" style="flex:1;min-width:200px" onkeydown="if(event.key==='Enter')loadSessions(0)" />
        <label class="check"><input id="includeInternal" type="checkbox" onchange="loadSessions(0)">显示子任务</label>
        <label class="check" title="按当前客户端和搜索范围统计，不受状态筛选影响"><input id="onlyDuplicates" type="checkbox" onchange="loadSessions(0)">仅看同名 <span id="duplicateCount">–</span></label>
        <button class="primary" onclick="loadSessions(0)">查询</button>
        <button onclick="checkMissing()">检查 Codex 遗漏</button>
      </div>
      <div class="toolbar" id="attentionFilters" role="group" aria-label="按待处理原因筛选">
        ${Object.entries(attentionLabels).map(([key, label]) => `<button data-attention="${key}" aria-pressed="false" title="只看${label}的会话，再次点击取消筛选">${label} <span>–</span></button>`).join('\n        ')}
        <span class="note" id="sessionRefreshState"></span>
      </div>
      <div id="offlineBanner" style="display:none;margin-bottom:12px;padding:10px 14px;border-radius:8px;background:#2b2314;border:1px solid #8a6d28;color:#f5d580;font-size:13px"></div>
      <div class="table-wrap">
        <table class="sessions-table">
          <thead>
            <tr>
              <th>Agent</th>
              <th>当前标题 / 工作目录</th>
              <th>状态</th>
              <th>最近活动</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody id="sessionsBody">
            <tr><td colspan="5" class="empty">正在读取各 Agent 会话...</td></tr>
          </tbody>
        </table>
      </div>
      <div class="pager">
        <span class="note" id="pageSummary" role="status"></span>
        <select id="pageSize" aria-label="每页会话数" onchange="loadSessions(0)"><option value="25">每页 25 条</option><option value="50">每页 50 条</option><option value="100">每页 100 条</option></select>
        <button id="prevPage" onclick="loadSessions(pageOffset - pageLimit())" disabled>上一页</button>
        <button id="nextPage" onclick="loadSessions(pageOffset + pageLimit())" disabled>下一页</button>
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
        <div class="switch-row">
          <button id="testModel" onclick="testLlm()">测试摘要模型</button>
          <button class="primary" onclick="manageHooks('install','all')">全部挂载/修复 Hooks</button>
          <button class="danger" onclick="manageHooks('uninstall','all')">全部卸载 Hooks</button>
        </div>
      </div>
      <div id="modelResult" class="note" role="status"></div>
      <div id="healthResult" class="note"></div>
      <div id="hookResults" class="results" role="status"></div>
    </div>
    <div class="card">
      <div class="toolbar between"><h2>Codex 同步诊断</h2><button onclick="checkMissing()">检查遗漏状态</button></div>
      <div id="syncHealth" class="results note"></div>
    </div>
    <div id="hooksGrid" class="grid"></div>
  </section>

  <!-- Tab 3: Config -->
  <section id="tab-config" class="panel">
    ${settingsForm}
  </section>

  <!-- Tab 4: Backfill & Logs -->
  <section id="tab-backfill" class="panel">
    <div class="card">
      <div class="toolbar" id="batchControls">
        <select id="batchMode" aria-label="批量操作">
          <option value="outdated">更新旧版标题</option>
          <option value="backfill">重新生成标题</option>
          <option value="restyle">重排已有标题</option>
          <option value="reconcile">补齐 Codex 遗漏状态</option>
        </select>
        <select id="bfAgent" aria-label="批量处理客户端"></select>
        <select id="previewVersion" aria-label="预览版本" hidden><option value="current">当前预览</option></select>
        <label id="batchLimit">最多 <input id="bfLimit" type="number" value="10" min="1" max="500" style="width:82px" /> 条</label>
        <label class="check" id="batchNeeds"><input type="checkbox" id="bfOnlyNeeds" checked /> 仅处理需要重命名或缺少进度的会话</label>
        <button class="primary" id="btnPreviewBf" onclick="previewBackfill()">生成预览</button>
      </div>
      <div class="toolbar" id="outdatedActions" hidden>
        <span id="outdatedSummary" role="status"></span>
        <button id="previewOutdated" onclick="outdatedBatch('preview')">生成预览</button>
        <button id="retryOutdated" onclick="outdatedBatch('retry')">仅重试失败项</button>
        <button id="regenerateOutdated" onclick="outdatedBatch('regenerate')">全部重新生成</button>
        <button class="primary" id="applyOutdated" onclick="outdatedBatch('apply')">一键生成并写入</button>
      </div>
      <div id="outdatedInfo" class="note" hidden></div>
      <div id="bfContainer" class="table-wrap" aria-live="polite"></div>
      <div class="toolbar between batch-actions">
        <span id="batchSummary" class="note" role="status"></span>
        <button class="primary" id="btnApplyBf" onclick="applyBackfill()" disabled>写入选中项</button>
      </div>
      <div id="snapshots" class="results" aria-live="polite"></div>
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
${titleDialog}
<div id="toast" class="toast" role="status"></div>

<script>
const AGENT_NAMES = ${JSON.stringify(AGENT_LABELS)};
const ATTENTION_LABELS = ${JSON.stringify(attentionLabels)};
const STATUS_LABELS = { running:'⏳ 进行中', waiting:'⏸️ 待确认', permission:'🔐 待授权', review:'📋 待验收', done:'✅ 已完成', error:'❌ 异常', interrupted:'⏹️ 已中断', unknown:'⚪ 未知状态', none:'无标记' };
const get = id => document.getElementById(id);
const openTitleDialog = (${mountTitleDialog})({ get, esc, api, toast, reload: () => loadSessions(pageOffset, false, true), rename: promptRename });
const { loadConfigUI, hasUnsavedSettings } = (${mountSettings})({api, toast, updateGlobalBadge, previewExisting, onSaved: invalidateTitlePreview, agents:AGENT_NAMES, presets:${JSON.stringify(PREFIX_PRESETS)}});
let pageOffset = 0;
let requestVersion = 0;
let attention = '';
let sessionsLoading = false;
let sessionsEditing = 0;
let lastSessionQuery = '';
let lastSessionRows = '';
let lastSessionRefresh = 0;
let previewId = '';
let pendingPreview;
let outdatedScan;
const skippedChoices = new Set(readPreference('unchecked', []));
function readPreference(key, fallback) {
  try { return JSON.parse(localStorage.getItem('ats.' + key)) ?? fallback; } catch { return fallback; }
}
function savePreference(key, value) {
  try { localStorage.setItem('ats.' + key, JSON.stringify(value)); } catch {}
}
const pageLimit = () => Number(get('pageSize').value);
get('bfAgent').innerHTML = get('fAgent').innerHTML;
const savedAgent = readPreference('agent', 'all');
if (Object.hasOwn(AGENT_NAMES, savedAgent)) get('bfAgent').value = savedAgent;
get('batchControls').addEventListener('change', event => {
  if (event.target.id === 'bfAgent') savePreference('agent', get('bfAgent').value);
  if (get('batchMode').value === 'outdated') outdatedBatch();
  else resetBatch();
});
resetBatch();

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
  if (name === 'backfill') {
    loadLogs();
    if (get('batchMode').value === 'outdated' && !outdatedScan && !pendingPreview) outdatedBatch();
  }
  if (name === 'sessions') loadSessions();
}

function selectAttention(category) {
  attention = category;
  if (category) {
    get('activeAttention').textContent = ATTENTION_LABELS[category];
    get('fStatus').value = 'attention';
  } else if (get('fStatus').value === 'attention') get('fStatus').value = 'all';
  for (const button of get('attentionFilters').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.attention === attention));
  }
  loadSessions(0);
}

get('attentionFilters').onclick = event => {
  const button = event.target.closest('button[data-attention]');
  if (button) selectAttention(attention === button.dataset.attention ? '' : button.dataset.attention);
};

function taskDetail(session) {
  const { progress, reason } = session;
  const details = [];
  if (progress && session.status !== 'done') {
    const { label, step, completed, total, inFlight } = progress;
    const phase = label || (inFlight ? '工具执行中' : '');
    if (phase && !session.title?.includes(phase)) details.push(phase);
    if (Number.isSafeInteger(completed) && Number.isSafeInteger(total) && total > 0 && completed >= 0 && completed <= total) {
      const count = completed + '/' + total;
      if (!session.title?.includes(count)) details.push('已完成 ' + count);
    }
    if (step && step !== phase && !session.title?.includes(step)) details.push(step);
  }
  const label = Object.hasOwn(ATTENTION_LABELS, session.attention) ? ATTENTION_LABELS[session.attention] : '';
  const explanation = reason && String(reason).startsWith(label) ? reason : [label, reason].filter(Boolean).join(' · ');
  const color = session.attention === 'error' ? 'issue' : 'notice';
  return (details.length ? '<div class="task-detail task-phase">' + esc(details.join(' · ')) + '</div>' : '') +
    (explanation ? '<div class="task-detail ' + color + '">' + esc(explanation) + '</div>' : '');
}

function duplicateDetail(session) {
  if (!(session.duplicateSize >= 2)) return '';
  const available = session.duplicateSuggestion && !session.locked && !session.fullyLocked && !session.offline && !session.internal;
  const label = esc(String(session.duplicateSize)) + ' 条同名';
  const detail = available
    ? '<button class="sm" data-action="duplicate" aria-haspopup="dialog">区分同名</button><div class="title-main">建议 · ' + esc(session.duplicateSuggestion) + '</div>'
    : session.duplicateReason ? ' · ' + esc(session.duplicateReason) : '';
  return '<div class="task-detail duplicate-detail">' + label + detail + '</div>';
}

function sessionQuery() {
  return new URLSearchParams({ agent: get('fAgent').value, status: attention ? 'all' : get('fStatus').value,
    attention, query: get('fQuery').value, limit: pageLimit(), offset: pageOffset,
    includeInternal: get('includeInternal').checked, duplicates: get('onlyDuplicates').checked }).toString();
}

function canRefreshSessions() {
  return !document.hidden && get('tab-sessions')?.classList.contains('active') && !sessionsEditing && !pendingPreview &&
    !get('titleDialog').open && !get('btnPreviewBf').disabled && !get('sessionsBody').querySelector('select:focus,button:focus,summary:focus') &&
    window.getSelection()?.isCollapsed !== false && sessionQuery() === lastSessionQuery;
}

function refreshSessionsIfIdle() {
  if (!sessionsLoading && Date.now() - lastSessionRefresh >= 15000 && canRefreshSessions()) loadSessions(pageOffset, true);
}

async function loadSessions(offset = pageOffset, quiet = false, preserve = quiet) {
  if (!get('tab-sessions')?.classList.contains('active')) return;
  const revision = ++requestVersion;
  sessionsLoading = true;
  pageOffset = Math.max(0, offset);
  const tbody = get('sessionsBody');
  const refreshState = get('sessionRefreshState');
  lastSessionQuery = sessionQuery();
  if (!preserve) {
    get('prevPage').disabled = true;
    get('nextPage').disabled = true;
    get('pageSummary').textContent = '';
    refreshState.textContent = '正在更新…';
    tbody.innerHTML = '<tr><td colspan="5" class="empty">加载中...</td></tr>';
  }
  try {
    const data = await api('/api/sessions?' + lastSessionQuery + (quiet ? '&auto=true' : ''), { signal: AbortSignal.timeout(30000) });
    if (revision !== requestVersion || (quiet && !canRefreshSessions())) return;
    if (!data.sessions.length && pageOffset > 0) return loadSessions(0, quiet, preserve);
    lastSessionRefresh = Date.now();
    refreshState.textContent = '更新于 ' + new Date(lastSessionRefresh).toLocaleTimeString('zh-CN', { hour12: false });
    refreshState.title = '总览可见时每 20 秒自动更新';
    get('duplicateCount').textContent = data.duplicateCount ?? 0;
    for (const button of get('attentionFilters').querySelectorAll('button')) {
      button.querySelector('span').textContent = data.counts[button.dataset.attention] ?? 0;
    }
    const signature = JSON.stringify([data.sessions, data.offlineAttention]);
    if (quiet && signature === lastSessionRows && get('nextPage').disabled === !data.hasMore) return;
    lastSessionRows = signature;
    get('prevPage').disabled = !pageOffset;
    get('nextPage').disabled = !data.hasMore;
    get('pageSummary').textContent = data.sessions.length ? '第 ' + (pageOffset + 1) + '–' + (pageOffset + data.sessions.length) + ' 条' : '';
    const offlineRows = (data.sessions || []).filter(s => s.offline);
    const banner = document.getElementById('offlineBanner');
    if (offlineRows.length || data.offlineAttention) {
      banner.style.display = 'block';
      const cached = data.offlineAttention ? '待处理总数中有 ' + data.offlineAttention + ' 条来自离线缓存，状态可能已变化。' : '当前显示的是本地缓存标题。';
      banner.textContent = 'Antigravity 当前离线。' + cached + '启动后点击刷新即可重新连接。';
    } else {
      banner.style.display = 'none';
    }
    if (!data.sessions.length) {
      const empty = get('onlyDuplicates').checked ? '当前筛选范围没有同名会话' : attention ? '当前范围没有' + ATTENTION_LABELS[attention] + '的会话' : '没有匹配的会话记录';
      tbody.innerHTML = '<tr><td colspan="5" class="empty">' + empty + '</td></tr>';
      return;
    }
    const expanded = new Set([...tbody.querySelectorAll('details[open]')].map(block => block.closest('tr').dataset.key));
    const anchor = preserve && window.scrollY > 0 && [...tbody.rows].find(row => row.getBoundingClientRect().bottom > 0);
    const anchorTop = anchor && anchor.getBoundingClientRect().top;
    tbody.innerHTML = data.sessions.map((s, index) => {
      const key = JSON.stringify([s.agent, s.id, s.variant]);
      const sidShort = s.id.length > 14 ? s.id.slice(0, 12) + '…' : s.id;
      const progress = s.status === 'untagged' ? 'none' : s.statusDetail || s.status;
      const blocked = s.offline || s.fullyLocked;
      const reason = s.fullyLocked ? '完全锁定，标题与进度均保持不变' : s.locked ? '锁定正文，允许更新进度' : '允许自动同步';
      const lengths = ['short','standard','detailed'].map((key, position) => s.titles?.[key] ? ['简洁','标准','详细'][position] + ' · ' + s.titles[key] : '').filter(Boolean);
      const note = s.offline ? '离线缓存' : s.internal ? '子任务' : '';
      return \`<tr data-index="\${index}" data-key="\${esc(key)}">
        <td>\${esc(s.agentLabel)}\${note ? '<div class="note">'+note+'</div>' : ''}</td>
        <td class="title-cell">
          <div class="title-main">\${esc(s.title || '(无标题)')}</div>
          <div class="title-sub" title="\${esc([s.cwd, s.id].filter(Boolean).join(' · '))}">\${esc(s.cwd || sidShort)}</div>
          \${taskDetail(s)}
          \${duplicateDetail(s)}
          \${lengths.length && !s.locked ? '<details class="note"' + (expanded.has(key) ? ' open' : '') + '><summary>标题候选</summary>' + lengths.map(esc).join('<br>') + '</details>' : ''}
          \${s.lastWriteError ? '<div class="issue">' + esc(s.lastWriteError) + '</div>' : ''}
        </td>
        <td>
          <select class="status-picker" data-action="status" aria-label="切换进度" \${blocked?'disabled':''}>
            \${Object.entries(STATUS_LABELS).map(([key,label]) => '<option value="' + key + '"' + (key === progress ? ' selected' : '') + '>' + label + '</option>').join('')}
          </select>
        </td>
        <td class="mono" title="\${s.progress?.activityAt ? '最近活动' : '会话更新时间'}">\${fmtTime(s.progress?.activityAt || s.updatedAt)}</td>
        <td>
          <div class="actions-cell">
            <button class="sm" data-action="rename" \${blocked?'disabled':''}>改名</button>
            <button class="sm" data-action="history" aria-haspopup="dialog">历史</button>
            <button class="sm" data-action="regenerate" \${s.locked || blocked?'disabled title="请先解锁标题并确认客户端在线"':''}>AI 重算</button>
            <select data-action="lock" aria-label="名称保护" title="\${esc(reason + (s.lockReason ? ' · ' + s.lockReason : ''))}" \${s.offline?'disabled':''}>
              <option value="unlocked" \${!s.locked && !s.fullyLocked?'selected':''}>未锁定</option>
              <option value="text" \${s.locked && !s.fullyLocked?'selected':''}>锁定正文</option>
              <option value="full" \${s.fullyLocked?'selected':''}>完全锁定</option>
            </select>
          </div>
        </td>
      </tr>\`;
    }).join('');
    if (anchor) {
      const current = [...tbody.rows].find(row => row.dataset.key === anchor.dataset.key);
      if (current) window.scrollBy(0, current.getBoundingClientRect().top - anchorTop);
    }
    tbody.onchange = tbody.onclick = async event => {
      const control = event.target;
      if (event.type === 'click' && !control.matches('button[data-action]')) return;
      if (!control.dataset.action) return;
      const item = data.sessions[control.closest('tr').dataset.index];
      sessionsEditing++;
      try {
        if (control.dataset.action === 'history' || control.dataset.action === 'duplicate') await openTitleDialog(item, control.dataset.action === 'history');
        if (control.dataset.action === 'status') await quickStatus(item.agent, item.id, control.value, item.variant);
        if (control.dataset.action === 'lock') await toggleLock(item.agent, item.id, control.value, item.variant);
        if (control.dataset.action === 'rename') await promptRename(item.agent, item.id, item.coreTitle || item.title || '', item.variant);
        if (control.dataset.action === 'regenerate') await regenOne(item.agent, item.id, control, item.variant);
      } finally { sessionsEditing--; }
    };
  } catch (e) {
    if (revision !== requestVersion) return;
    refreshState.textContent = '更新失败，稍后重试';
    refreshState.title = e.message;
    if (preserve) return;
    lastSessionRows = '';
    get('prevPage').disabled = !pageOffset;
    tbody.innerHTML = \`<tr><td colspan="5" class="empty">加载失败：\${esc(e.message)}</td></tr>\`;
  } finally {
    if (revision === requestVersion) sessionsLoading = false;
  }
}

async function promptRename(agent, id, currentCore, variant) {
  const next = prompt('输入新名称。保存后将锁定文字，只更新状态图标。', currentCore);
  if (next === null || !next.trim()) return;
  try {
    const res = await api('/api/sessions/rename', { method: 'POST', body: { agent, sessionId: id, variant, title: next.trim(), lock: true } });
    toast(res.ok ? ('已更新：' + res.title) : ('写入失败：' + res.error));
    await loadSessions(pageOffset, false, true);
  } catch (e) { toast('失败：' + e.message); }
}

async function quickStatus(agent, id, status, variant) {
  try {
    const res = await api('/api/sessions/rename', { method: 'POST', body: { agent, sessionId: id, variant, status } });
    toast(res.ok ? ('状态已切换：' + res.title) : ('切换失败：' + res.error));
  } catch (e) { toast('失败：' + e.message); }
  finally { loadSessions(); }
}

async function toggleLock(agent, id, value, variant) {
  try {
    const result = await api('/api/sessions/lock', { method: 'POST', body: { agent, sessionId: id, variant, locked: value !== 'unlocked', fullyLocked: value === 'full' } });
    if (!result.ok) throw new Error(result.error || '锁定失败');
    toast({ unlocked: '已解除锁定', text: '已锁定正文，仍会同步进度', full: '已锁定正文和进度' }[value]);
  } catch (e) { toast('失败：' + e.message); }
  finally { loadSessions(); }
}

async function regenOne(agent, id, btn, variant) {
  btn.disabled = true; btn.textContent = '生成中…';
  try {
    const res = await api('/api/sessions/regenerate', { method: 'POST', body: { agent, sessionId: id, variant } });
    toast(res.ok ? ('已重算：' + res.newTitle) : ('重算失败：' + res.error));
    loadSessions();
  } catch (e) { toast('失败：' + e.message); }
  finally { btn.disabled = false; btn.textContent = 'AI重算'; }
}

async function loadHooks() {
  try {
    const data = await api('/api/status');
    updateGlobalBadge(data.config);
    document.getElementById('llmInfo').textContent = (data.config.llm.baseUrl || '') + ' · ' + (data.config.llm.model || '');
    const agyNote = data.agy?.ok
      ? ('Antigravity 本地 RPC 已连接 (' + data.agy.address + ')')
      : ('Antigravity 本地 RPC 离线，请启动 Antigravity 后刷新。');
    document.getElementById('healthResult').textContent = agyNote;
    const health = data.syncHealth?.codex;
    const when = timestamp => timestamp ? fmtTime(timestamp) : '暂无记录';
    get('syncHealth').textContent = health ? [
      '上次触发 ' + when(health.lastHookAt) + '   ·   上次写入 ' + when(health.lastWriteAt) + '   ·   待补齐 ' + (health.pending ?? '未知') + ' 条',
      '最近模型耗时 ' + (health.lastModelMs == null ? '尚未记录' : health.lastModelMs + ' ms'),
      health.desktop === 'verified' ? '桌面侧栏已验证' : '桌面侧栏尚未核验。写入成功后，客户端可能尚未刷新。',
      health.lastError ? '最近异常 ' + when(health.lastErrorAt) + '   ' + health.lastError : '',
    ].filter(Boolean).join('\\n') : '暂无诊断记录';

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
        \${h.expectedCount ? '<p class="note">' + h.trustedEnabledCount + '/' + h.expectedCount + ' 条钩子已启用并受信任</p>' : ''}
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
  if (action === 'uninstall' && !confirm('卸载' + (agent === 'all' ? '所有客户端' : AGENT_NAMES[agent]) + '的标题同步钩子？')) return;
  const box = get('hookResults');
  box.textContent = '正在处理钩子…';
  try {
    const response = await api('/api/hooks', { method: 'POST', body: { action, agent } });
    box.className = 'results ' + (response.ok ? 'success' : 'notice');
    box.textContent = Object.entries(response.result).map(([key, result]) => {
      const label = result.skipped ? '已跳过' : !result.ok ? '操作失败' : action === 'install' ? '已写入配置' : '已卸载';
      return [AGENT_NAMES[key], label, result.error || result.detail].filter(Boolean).join(' · ');
    }).join('\\n') || '没有可操作的客户端。';
    await loadHooks();
  } catch (e) { box.className = 'issue'; box.textContent = '操作失败，' + e.message; }
}

async function testLlm() {
  const el = get('modelResult');
  get('testModel').disabled = true;
  el.className = 'note';
  el.textContent = '正在测试摘要模型连接...';
  try {
    const r = await api('/api/test-llm', { method: 'POST' });
    const check = value => value === undefined ? '未检验' : value ? '通过' : '未通过';
    el.className = 'results ' + (r.ok ? 'success' : 'issue');
    const examples = r.schemaOk && r.sampleTitles ? ['简洁  ' + (r.sampleTitles.short || '无可用候选'), '标准  ' + (r.sampleTitles.standard || '无可用候选'), '详细  ' + (r.sampleTitles.detailed || '无可用候选')] : [];
    el.textContent = ['连接' + check(r.transportOk) + ' · 格式' + check(r.schemaOk) + ' · 主题' + check(r.topicOk) + ' · ' + r.latencyMs + ' ms',
      r.error, ...examples].filter(Boolean).join('\\n');
  } catch (e) { el.className = 'issue'; el.textContent = '测试异常，' + e.message; }
  finally { get('testModel').disabled = false; }
}

function resetBatch() {
  previewId = '';
  clearInterval(pendingPreview?.timer);
  pendingPreview = null;
  outdatedScan = null;
  const mode = get('batchMode').value;
  const outdated = mode === 'outdated';
  get('bfAgent').hidden = mode === 'reconcile';
  get('batchLimit').hidden = mode === 'reconcile' || outdated;
  get('batchNeeds').hidden = mode !== 'backfill';
  get('outdatedActions').hidden = true;
  get('outdatedInfo').hidden = true;
  get('previewVersion').hidden = true;
  get('btnPreviewBf').textContent = outdated ? '刷新名单' : '生成预览';
  get('btnPreviewBf').title = outdated ? '只核对本地记录，保留已生成的预览' : '';
  get('btnPreviewBf').classList.toggle('primary', !outdated);
  get('btnApplyBf').hidden = outdated;
  get('btnApplyBf').disabled = true;
  get('bfContainer').replaceChildren();
  get('batchSummary').textContent = {
    backfill: '点击「生成预览」后按已保存的规则调用模型，跳过已锁定的会话。',
    outdated: '扫描当前范围内的全部旧版标题，不调用模型。',
    restyle: '只用已有标题和缓存候选排版。锁定正文的会话只更新进度，完全锁定的会话会跳过。',
    reconcile: '核对 Codex 已记录的会话，确认后仅补齐遗漏的状态。',
  }[mode];
}

function invalidateTitlePreview() {
  const mode = get('batchMode').value;
  if (mode === 'reconcile' || pendingPreview?.action === 'apply' || (!previewId && !pendingPreview && !outdatedScan)) return;
  if (mode === 'outdated') return outdatedBatch();
  resetBatch();
  batchBusy(false);
  get('batchSummary').textContent = '规则已更新，请重新生成预览。';
}

function needsSettingsSave() {
  if (get('batchMode').value === 'reconcile' || !hasUnsavedSettings()) return false;
  toast('请先到「规则与模型」保存修改，再继续操作。');
  return true;
}

function previewExisting(agent, mode) {
  if (get('btnPreviewBf').disabled) return toast('上一批仍在处理中，请稍后再试。');
  const sameView = mode === 'outdated' && get('batchMode').value === mode && get('bfAgent').value === agent && outdatedScan;
  get('batchMode').value = mode;
  get('bfAgent').value = agent;
  savePreference('agent', agent);
  if (!sameView) resetBatch();
  switchTab('backfill');
  if (mode === 'outdated') return;
  if (mode === 'restyle') previewBackfill();
  else get('btnPreviewBf').focus();
}

function checkMissing() {
  if (get('btnPreviewBf').disabled) return toast('上一批仍在处理中，请稍后再试。');
  get('batchMode').value = 'reconcile';
  switchTab('backfill');
  resetBatch();
  previewBackfill();
}

function batchBusy(busy) {
  document.querySelectorAll('#batchControls input, #batchControls button, #batchControls select, #bfContainer input, #outdatedActions button').forEach(control => control.disabled = busy);
  get('btnApplyBf').disabled = busy || !previewId || !document.querySelector('.bf-chk:checked');
}

function showOutdatedScan(result, progress = false) {
  const { items, uncertain, history = [], version = 'current' } = result;
  const total = items.length;
  if (result.error || (!progress && total && !result.scanId)) throw new Error(result.error || '扫描结果无效');
  if (!progress) outdatedScan = result;
  const pending = items.filter(item => item.pending).length;
  const failed = items.filter(item => (item.ok === false || item.lastError) && !item.skipped && !item.applied).length;
  const unfinished = items.filter(item => !item.applied).length;
  const stale = items.filter(item => item.stale).length;
  const current = version === 'current';
  const versions = get('previewVersion');
  versions.hidden = history.length === 0;
  versions.replaceChildren(new Option('当前预览', 'current'), ...history.map(entry => new Option(entry.label, entry.id)));
  versions.value = version;
  get('outdatedActions').hidden = false;
  const offline = (result.offlineAgents || []).map(agent => AGENT_NAMES[agent] || agent).join('、');
  const notes = [uncertain && '已保留 ' + uncertain + ' 条来源不明的标题', offline && offline + ' 离线，启动后可刷新名单'];
  if (current && items.some(item => item.error?.includes('旧版未细分格式和宽度错误'))) {
    notes.push('旧版没有记录具体失败原因。新版已放宽长度和格式要求，可仅重试失败项，保留成功预览。');
  }
  get('outdatedSummary').textContent = total ? ['共 ' + total + ' 条', pending && '待生成 ' + pending + ' 条',
    failed && '失败 ' + failed + ' 条', stale && '已失效 ' + stale + ' 条'].filter(Boolean).join('，') : '没有需要更新的旧版标题';
  get('previewOutdated').hidden = !current || !pending;
  get('previewOutdated').textContent = (pending === total ? '生成预览 ' : '只生成待处理的 ') + pending + ' 条';
  get('applyOutdated').hidden = !current || !total || pending !== total;
  get('applyOutdated').textContent = '一键生成并写入 ' + total + ' 条';
  get('retryOutdated').hidden = !current || !failed;
  get('retryOutdated').textContent = '仅重试失败的 ' + failed + ' 条';
  get('regenerateOutdated').hidden = !current || !unfinished || pending === unfinished;
  get('regenerateOutdated').textContent = unfinished === total ? '全部重新生成' : '重新生成未写入项';
  const info = get('outdatedInfo');
  info.hidden = false;
  if (total) notes.unshift(current ? '刷新名单和写入已有预览不调用模型。' : '已保存的历史预览，可勾选写入。');
  info.textContent = notes.filter(Boolean).join('  ');
  for (const saved of result.snapshots || []) addSnapshot(saved);
  renderBatch(result, true);
  get('btnApplyBf').hidden = !progress && (!result.previewId || !document.querySelector('.bf-chk'));
  if (progress) batchBusy(true);
}

async function outdatedBatch(action) {
  if (action && (pendingPreview || !outdatedScan?.total || needsSettingsSave())) return;
  const agent = get('bfAgent').value;
  const version = get('previewVersion').value || 'current';
  const { scanId, items = [] } = outdatedScan || {};
  const total = items.filter(item => action === 'retry' ? (item.ok === false || item.lastError) && !item.skipped && !item.applied : action === 'preview' ? item.pending : !item.applied).length;
  const prompts = { apply: '生成并直接写入，写入前会保存快照', preview: '仅生成尚未预览的标题，不写入',
    retry: '只重试失败项，保留已有候选，不写入', regenerate: '重新生成未写入的标题，成功后替换当前预览，不写入' };
  if (action && !confirm(prompts[action] + '。将调用摘要模型处理 ' + total + ' 条会话，可能产生费用。确认继续？')) return;
  if (!action) {
    clearInterval(pendingPreview?.timer);
    get('batchLimit').hidden = get('batchNeeds').hidden = get('btnApplyBf').hidden = true;
    get('btnPreviewBf').textContent = '刷新名单';
    get('btnPreviewBf').classList.remove('primary');
    get('bfAgent').hidden = false;
    if (outdatedScan?.agent !== agent) resetBatch();
  }
  const request = { action };
  pendingPreview = request;
  batchBusy(true);
  const summary = get('batchSummary');
  summary.textContent = action ? '正在生成标题，0 / ' + total : '正在核对名单和已保存的预览，不调用模型。';
  const post = body => api('/api/outdated', { method: 'POST', body });
  function follow(id, resumed) {
    let polling = false;
    request.timer = setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const progress = await post({ scanId: id, action: 'progress' });
        if (pendingPreview !== request) return;
        if (!progress.stage && resumed) return outdatedBatch();
        if (progress.stage) {
          if (progress.items) showOutdatedScan(progress, true);
          summary.textContent = (progress.stage === 'write' ? '正在写入，' : '正在生成标题，') + progress.done + ' / ' + progress.total;
        }
      } catch (error) {
        if (pendingPreview === request && resumed) {
          clearInterval(request.timer);
          pendingPreview = null;
          batchBusy(false);
          summary.textContent = '进度读取失败，可刷新名单恢复已生成的预览。';
        }
      } finally { polling = false; }
    }, 1200);
  }
  if (action) follow(scanId, false);
  try {
    const result = await post(action ? { scanId, action } : { agent, version });
    if (pendingPreview !== request) return;
    if (result.busy) {
      request.resumed = true;
      showOutdatedScan(result, true);
      summary.textContent = '已接回正在处理的任务，' + result.done + ' / ' + result.total;
      follow(result.scanId, true);
    } else if (action === 'apply') {
      showBatchResult(result);
      get('outdatedActions').hidden = get('outdatedInfo').hidden = true;
      outdatedScan = null;
    } else {
      showOutdatedScan(result);
    }
  } catch (error) {
    if (pendingPreview === request) summary.textContent = error.message + '。可刷新名单，已保存的预览不会丢失。';
  } finally {
    if (!request.resumed) clearInterval(request.timer);
    if (pendingPreview === request && !request.resumed) {
      pendingPreview = null;
      batchBusy(false);
    }
  }
}

function renderBatch(result, preview) {
  const items = result.items || [];
  const box = get('bfContainer');
  const scrollTop = box.scrollTop;
  const outdated = get('batchMode').value === 'outdated';
  previewId = preview ? result.previewId : '';
  if (!items.length) {
    box.innerHTML = outdated ? '' : '<div class="empty">' + (get('batchMode').value === 'reconcile' ? '未发现遗漏的 Codex 状态。' : '本次没有匹配的会话，请调整范围后重试。') + '</div>';
    get('batchSummary').textContent = result.error || '';
    return;
  }
  const all = preview ? '<input type="checkbox" id="pickAll" checked aria-label="选择所有可写入的会话">' : '';
  box.innerHTML = '<table class="comparison"><thead><tr><th>' + all + '</th><th>客户端</th><th>原标题</th><th>新标题预览</th><th>处理结果</th></tr></thead><tbody>' + items.map((item, index) => {
    const canApply = item.ok && !item.skipped && !item.applied && !item.pending && item.newTitle;
    const checked = skippedChoices.has(item.candidateId) || item.lastError ? '' : ' checked';
    const check = preview && canApply ? '<input type="checkbox" class="bf-chk"' + checked + ' data-idx="' + index + '" aria-label="选择会话 ' + (index + 1) + '">' : '';
    const state = item.pending ? '待生成' : item.applied ? '已写入' : item.stale ? '已失效' : item.skipped ? '已跳过' :
      !item.ok ? '失败' : item.writeError ? '写入失败' : item.lastError ? '保留上次预览' : preview ? '可写入' : '已写入';
    const detail = item.writeError || item.lastError || item.error || item.reason || (item.skipped ? '受保护、内容无变化或已被修改' : '');
    const color = item.pending ? 'note' : item.skipped || item.lastError ? 'notice' : !item.ok || item.writeError ? 'issue' : 'success';
    return '<tr><td>' + check + '</td><td>' + esc(AGENT_NAMES[item.agent] || item.agent || 'Codex') + '<div class="mono">' + esc(item.sessionId?.slice(0,12)) + '</div></td>' +
      '<td>' + esc(item.oldTitle || '(空)') + '</td><td>' + esc(item.newTitle || '—') + '</td><td class="' + color + '">' + state + (detail ? '<div class="note">' + esc(detail) + '</div>' : '') + '</td></tr>';
  }).join('') + '</tbody></table>';
  box.scrollTop = scrollTop;
  const summary = '已跳过 ' + (result.skipped || 0) + ' 条，失败 ' + (result.failed || 0) + ' 条';
  if (!preview) {
    get('batchSummary').textContent = '已写入 ' + result.succeeded + ' 条，' + summary;
    return;
  }
  const boxes = [...box.querySelectorAll('.bf-chk')];
  const pickAll = get('pickAll');
  pickAll.hidden = !boxes.length;
  const count = event => {
    if (event && outdated) {
      for (const control of boxes) {
        const id = items[Number(control.dataset.idx)].candidateId;
        if (control.checked) skippedChoices.delete(id);
        else if (id) skippedChoices.add(id);
      }
      savePreference('unchecked', [...skippedChoices].slice(-4000));
    }
    const selected = boxes.filter(control => control.checked).length;
    pickAll.indeterminate = selected > 0 && selected < boxes.length;
    pickAll.checked = selected === boxes.length;
    get('btnApplyBf').disabled = !selected || !previewId;
    get('btnApplyBf').textContent = outdated ? '写入选中 ' + selected + ' 条' : '写入选中项';
    const applied = items.filter(item => item.applied).length;
    get('batchSummary').textContent = outdated ? [applied && '已写入 ' + applied + ' 条', boxes.length && '已选 ' + selected + ' / ' + boxes.length + ' 条可写入预览'].filter(Boolean).join('，') :
      '已选 ' + selected + ' / ' + boxes.length + ' 条，' + summary;
  };
  pickAll.onchange = event => { boxes.forEach(control => control.checked = pickAll.checked); count(event); };
  boxes.forEach(control => control.onchange = count);
  count();
}

async function previewBackfill() {
  const mode = get('batchMode').value;
  if (mode === 'outdated') return outdatedBatch();
  if (needsSettingsSave()) return;
  if (mode !== 'reconcile' && !get('bfLimit').reportValidity()) return;
  resetBatch();
  const request = {};
  pendingPreview = request;
  batchBusy(true);
  const box = get('bfContainer');
  box.innerHTML = '<div class="empty">正在生成预览…</div>';
  try {
    const res = await api('/api/' + mode, {
      method: 'POST',
      body: {
        agent: document.getElementById('bfAgent').value,
        limit: parseInt(document.getElementById('bfLimit').value, 10) || 10,
        onlyNeedsFix: document.getElementById('bfOnlyNeeds').checked,
        dryRun: true,
      },
    });
    if (pendingPreview === request) renderBatch(res, true);
  } catch (e) {
    if (pendingPreview === request) box.innerHTML = '<div class="empty">预览失败：' + esc(e.message) + '</div>';
  } finally {
    if (pendingPreview === request) {
      pendingPreview = null;
      batchBusy(false);
    }
  }
}

function showBatchResult(result) {
  renderBatch(result, false);
  if (result.snapshotId) addSnapshot(result);
  loadLogs();
  loadSessions();
}

async function applyBackfill() {
  if (needsSettingsSave()) return;
  const indices = [...document.querySelectorAll('.bf-chk:checked')].map(control => Number(control.dataset.idx));
  if (!indices.length || !previewId) return;
  const selection = { previewId, indices };
  const outdated = get('batchMode').value === 'outdated';
  if (outdated && !confirm('写入已勾选的 ' + indices.length + ' 条预览？不调用模型，写入前会保存快照。')) return;
  batchBusy(true);
  get('btnApplyBf').textContent = '正在写入…';
  try {
    const result = await api('/api/apply-preview', { method: 'POST', body: selection });
    if (outdated) {
      result.items.forEach((item, index) => {
        const previous = outdatedScan.items[indices[index]];
        if (item.skipped) Object.assign(previous, { skipped: true, error: item.error });
        else if (item.ok) previous.applied = true;
        else previous.writeError = item.error || '写入失败，已保留预览';
      });
      if (result.snapshotId) addSnapshot(result);
      showOutdatedScan(outdatedScan);
      get('batchSummary').textContent = '本次写入 ' + result.succeeded + ' 条，跳过 ' + result.skipped + ' 条，失败 ' + result.failed + ' 条。未写入的预览已保留。';
      loadLogs();
      loadSessions();
    } else showBatchResult(result);
  } catch (error) {
    if (!outdated) resetBatch();
    get('batchSummary').textContent = '写入失败，' + error.message;
  } finally {
    if (!outdated) get('btnApplyBf').textContent = '写入选中项';
    else get('btnApplyBf').textContent = '写入选中 ' + document.querySelectorAll('.bf-chk:checked').length + ' 条';
    batchBusy(false);
  }
}

function addSnapshot({ snapshotId, snapshotPath }) {
  if ([...get('snapshots').children].some(entry => entry.dataset.id === snapshotId)) return;
  const row = document.createElement('div');
  row.dataset.id = snapshotId;
  row.className = 'toolbar between batch-actions';
  const info = document.createElement('span');
  info.className = 'note';
  info.textContent = '快照已保存至 ' + snapshotPath;
  const button = document.createElement('button');
  button.textContent = '撤销这次写入';
  button.onclick = async () => {
    if (!confirm('还原这次写入前的标题？已锁定或另有修改的会话可能被跳过。')) return;
    button.disabled = true;
    try {
      const result = await api('/api/restore', { method:'POST', body:{ snapshotId } });
      const reasons = [...new Set((result.skippedItems || []).map(item => item.reason))];
      info.textContent = '已还原 ' + result.restored + ' 条，跳过 ' + result.skipped + ' 条，失败 ' + result.failed + ' 条。' + (reasons.length ? reasons.join('。') + '。' : '') + '快照 ' + snapshotPath;
      if (result.failed) button.disabled = false;
      else button.remove();
      if (result.restored && get('batchMode').value === 'outdated' && !get('btnPreviewBf').disabled) outdatedBatch();
      loadSessions();
      loadLogs();
    } catch (error) { button.disabled = false; toast('还原失败，' + error.message); }
  };
  row.append(info, button);
  get('snapshots').prepend(row);
}

async function loadLogs() {
  const box = document.getElementById('logsContainer');
  try {
    const data = await api('/api/logs?limit=60');
    if (!data.logs.length) { box.textContent = '(暂无事件日志)'; return; }
    box.textContent = data.logs.map(l =>
      \`[\${fmtTime(l.ts)}] [\${l.agent||'-'}] \${l.event||l.action||''} → \${l.title||''} \${l.error || ''} \${l.latencyMs ? '('+l.latencyMs+'ms)' : ''}\`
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
  if (!confirm('退出后各客户端的钩子仍可运行。如果没有运行 MCP 服务，Codex 和 Claude Code 的阶段更新与 Codex 自动校正将暂停。确定退出？')) return;
  try { await api('/api/shutdown', { method: 'POST' }); } catch (error) { return toast(error.message); }
  clearInterval(sessionRefreshTimer);
  clearInterval(pendingPreview?.timer);
  pendingPreview = null;
  requestVersion++;
  document.body.innerHTML = '<div style="padding:60px;text-align:center;color:#93a0b8">管理面板已退出，可关闭此标签页。</div>';
}

const pageVersion = ${JSON.stringify(pageVersion)};
let versionCheck = 0;
async function checkVersion() {
  const status = get('versionStatus');
  if (!status) return;
  const check = ++versionCheck;
  let message = '无法核实本地版本';
  let detail = '请确认面板可用并重新检查。';
  try {
    const response = await fetch('/api/version', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4000) });
    const { running, disk } = response.ok ? (await response.json() ?? {}) : {};
    const valid = build => typeof build?.version === 'string' && build.version && typeof build.fingerprint === 'string' && build.fingerprint;
    const same = (left, right) => left.version === right.version && left.fingerprint === right.fingerprint;
    const label = build => 'v' + build.version + ' · ' + build.fingerprint;
    if (valid(running) && valid(disk)) {
      detail = '运行中 ' + label(running) + '，本机文件 ' + label(disk) + '。';
      if (!same(running, disk)) {
        message = '需重启面板';
        detail += '请退出面板后重新打开。';
      } else if (valid(pageVersion)) {
        message = same(pageVersion, running) ? '本地已是最新' : '页面可刷新';
        if (message === '页面可刷新') detail += '请用浏览器重新加载本页。';
      }
    }
  } catch (error) {
    if (error.name === 'TypeError') {
      message = '连接已断开';
      detail = '请确认本地面板正在运行。';
    }
  }
  if (check !== versionCheck) return;
  status.textContent = message;
  status.title = detail;
  status.classList.toggle('notice', message !== '本地已是最新');
}

async function refreshAll() {
  checkVersion();
  const active = document.querySelector('.tab.active')?.dataset.tab;
  if (active === 'hooks') return loadHooks();
  if (active === 'config') return loadConfigUI();
  if (active === 'backfill') return loadLogs();
  try {
    const data = await api('/api/config');
    updateGlobalBadge(data.config);
    loadSessions();
  } catch (error) { toast('刷新失败，' + error.message); }
}

window.addEventListener('pageshow', event => { if (event.persisted) checkVersion(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  checkVersion();
  refreshSessionsIfIdle();
});
const sessionRefreshTimer = setInterval(refreshSessionsIfIdle, 20000);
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

  const running = readLocalVersion() ?? { version: PACKAGE_VERSION, fingerprint: null };
  const html = renderPage(running);
  let lastActivity = Date.now();
  let server;
  const previews = new Map();
  const snapshots = new Map();
  const scans = new Map();
  const drafts = openTitlePreviews();
  let updating;

  function withSnapshot(result) {
    if (!result.snapshotPath) return result;
    return { ...result, snapshotId: remember(snapshots, result.snapshotPath) };
  }

  function publishScan(scan) {
    const items = scan.items;
    const scanId = items.length ? remember(scans, scan) : null;
    const previewId = items.some(writable) ? remember(previews, scan) : null;
    const undo = [...snapshots].map(([snapshotId, snapshotPath]) => ({ snapshotId, snapshotPath }));
    return { ...scan, total: items.length, scanId, previewId, snapshots: undo };
  }

  async function outdatedRequest(body, res) {
    const { action, agent = 'all', scanId, version = 'current' } = body;
    if (action === 'progress') {
      return sendJson(res, 200, updating?.scanId === scanId ? updating?.progress ?? {} : {});
    }
    if (updating) {
      if (!action && updating.agent === agent && updating.progress) {
        return sendJson(res, 200, { ...updating.progress, scanId: updating.scanId, busy: true });
      }
      return sendJson(res, 409, { error: '另一批旧版标题仍在处理中，请稍后再试' });
    }
    if (action === undefined) {
      if (agent !== 'all' && !Object.hasOwn(AGENT_LABELS, agent)) return sendJson(res, 400, { error: '无效的客户端' });
      const scan = await scanOutdatedTitles({ agent });
      const view = drafts.view(scan.items, version);
      return sendJson(res, 200, publishScan({ ...scan, ...view, agent }));
    }
    if (!['preview', 'apply', 'regenerate', 'retry'].includes(action)) return sendJson(res, 400, { error: '无效的更新操作' });
    const scan = scans.get(scanId);
    if (!scan) return sendJson(res, 409, { error: '旧版标题名单已失效，请重新扫描以恢复已保存的预览' });
    if (scan.version !== 'current') return sendJson(res, 409, { error: '历史预览不可重新生成，请先切换到当前预览' });
    if (!drafts.unchanged(scan.items)) return sendJson(res, 409, { error: '其他页面已更新预览，请刷新名单' });
    const direct = action === 'apply' && scan.items.every(item => item.pending);
    if (action === 'apply' && !direct) return sendJson(res, 409, { error: '已有预览，请勾选确认后写入' });
    const generate = scan.items.filter(item => !item.applied && (direct || action === 'regenerate' ||
      (action === 'preview' && item.pending) || (action === 'retry' && (item.ok === false || item.lastError) && !item.skipped)));
    const working = scan.items.slice();
    const position = new Map(working.map((item, index) => [previewKey(item), index]));
    const progress = { ...scan, items: working, stage: 'llm', done: 0, total: generate.length };
    scans.delete(scanId);
    updating = { scanId, agent: scan.agent, progress };
    try {
      if (generate.length) {
        const rows = generate.map(({ agent, sessionId, variant, oldTitle, eventId, titleRule }) =>
          ({ agent, sessionId, variant, oldTitle, eventId, titleRule }));
        await backfillSessions({ agent: scan.agent, limit: 0, outdatedOnly: true, scannedItems: rows,
          dryRun: true, retryOnFailure: false, onItem(item) {
            const index = position.get(previewKey(item));
            working[index] = drafts.save(scan.items[index], item);
            progress.done++;
            if (progress.done % 10 === 0) drafts.flush();
          } });
        drafts.flush();
      }
      if (direct) {
        const result = await applyBackfillPreview(working, update => Object.assign(progress, update));
        return sendJson(res, 200, withSnapshot(result));
      }
      return sendJson(res, 200, publishScan({ ...scan, items: working }));
    } finally {
      updating = null;
      drafts.flush();
    }
  }

  const cleanupInfo = () => {
    try {
      if (fs.existsSync(UI_INFO_PATH)) {
        const cur = JSON.parse(fs.readFileSync(UI_INFO_PATH, 'utf8'));
        if (cur?.pid === process.pid) fs.unlinkSync(UI_INFO_PATH);
      }
    } catch {}
  };

  server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', `http://${host}`);
    const pathname = u.pathname;
    if (pathname !== '/api/sessions' || u.searchParams.get('auto') !== 'true') lastActivity = Date.now();

    try {
      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/version') {
        return sendJson(res, 200, { running, disk: readLocalVersion() });
      }
      if (req.method === 'GET' && pathname === '/api/ping') {
        return sendJson(res, 200, { ok: true, pid: process.pid });
      }
      if (req.method === 'GET' && pathname === '/api/config') {
        return sendJson(res, 200, { config: publicConfig(loadConfig()) });
      }
      if (req.method === 'POST' && pathname === '/api/config') {
        const patch = await readJsonBody(req);
        const config = updateConfig(patch);
        previews.clear();
        scans.clear();
        return sendJson(res, 200, { config: publicConfig(config) });
      }
      if (req.method === 'POST' && pathname === '/api/style-preview') {
        const { config, agent } = await readJsonBody(req);
        return sendJson(res, 200, previewStyle(config, agent));
      }
      if (req.method === 'GET' && pathname === '/api/preferences') {
        return sendJson(res, 200, preferenceSummary(loadConfig()));
      }
      if (req.method === 'POST' && pathname === '/api/preferences/clear') {
        const { confirm, value } = await readJsonBody(req);
        if (confirm !== true) return sendJson(res, 400, { error: '请先确认清空学习数据' });
        if (value !== undefined && !preferenceSummary(loadConfig()).suggestions.some(item => item.value === value)) {
          return sendJson(res, 409, { error: '该建议已变化，请刷新后重试' });
        }
        clearPreferenceStats(value);
        return sendJson(res, 200, preferenceSummary(loadConfig()));
      }
      if (req.method === 'GET' && pathname === '/api/status') {
        const [hooks, agy, syncHealth] = await Promise.all([
          getVerifiedHooksStatus('all'),
          pingAgy(),
          getSyncHealth(),
        ]);
        return sendJson(res, 200, { config: publicConfig(loadConfig()), hooks, agy, syncHealth });
      }
      if (req.method === 'POST' && pathname === '/api/hooks') {
        const body = await readJsonBody(req);
        const result =
          body.action === 'uninstall'
            ? uninstallHooks(body.agent || 'all')
            : installHooks(body.agent || 'all');
        const values = Object.values(result);
        const ok = values.length > 0 && values.every(item => item.ok && !item.skipped);
        return sendJson(res, 200, { ok, result });
      }
      if (req.method === 'POST' && pathname === '/api/test-llm') {
        const result = await testLlmConnection(loadConfig());
        return sendJson(res, 200, result);
      }
      if (req.method === 'GET' && pathname === '/api/sessions') {
        const limit = Math.min(500, Math.max(1, Number.parseInt(u.searchParams.get('limit'), 10) || 40));
        const offset = Math.max(0, Number.parseInt(u.searchParams.get('offset'), 10) || 0);
        const attention = u.searchParams.get('attention') || '';
        if (attention && !Object.hasOwn(attentionLabels, attention)) return sendJson(res, 400, { error: '无效的待处理分类' });
        const page = await listSessionPage({
          agent: u.searchParams.get('agent') || 'all',
          status: u.searchParams.get('status') || 'all',
          duplicates: u.searchParams.get('duplicates') === 'true',
          attention,
          query: u.searchParams.get('query') || '',
          includeInternal: u.searchParams.get('includeInternal') === 'true',
          offset,
          limit,
        });
        return sendJson(res, 200, page);
      }
      if (req.method === 'POST' && pathname === '/api/history') {
        const { agent, sessionId, variant, beforeId } = await readJsonBody(req);
        return sendJson(res, 200, await getSessionHistory(agent, sessionId, { variant, beforeId }));
      }
      if (req.method === 'POST' && pathname === '/api/history/restore') {
        const { agent, sessionId, variant, id, expectedTitle, eventId, lock } = await readJsonBody(req);
        return sendJson(res, 200, await restoreSessionTitle(agent, sessionId, { variant, id, expectedTitle, eventId, lock }));
      }
      if (req.method === 'POST' && pathname === '/api/duplicates/apply') {
        const { agent, sessionId, variant, scope, expectedTitle, eventId, coreTitle } = await readJsonBody(req);
        return sendJson(res, 200, await applyDuplicateSuggestion(agent, sessionId, { variant, scope, expectedTitle, eventId, coreTitle }));
      }
      if (req.method === 'POST' && pathname === '/api/sessions/rename') {
        const b = await readJsonBody(req);
        const r = await renameSession(b.agent, b.sessionId, b.title, { status: b.status, lock: b.lock, expectedTitle: b.expectedTitle, variant: b.variant });
        return sendJson(res, 200, r);
      }
      if (req.method === 'POST' && pathname === '/api/sessions/lock') {
        const b = await readJsonBody(req);
        const r = await lockSession(b.agent, b.sessionId, b.locked, Boolean(b.fullyLocked), b.variant);
        return sendJson(res, 200, r);
      }
      if (req.method === 'POST' && pathname === '/api/sessions/regenerate') {
        const b = await readJsonBody(req);
        const r = await regenerateSingleSession(b.agent, b.sessionId, { apply: true, variant: b.variant });
        return sendJson(res, 200, r);
      }
      if (req.method === 'POST' && pathname === '/api/outdated') {
        return await outdatedRequest(await readJsonBody(req), res);
      }
      if (req.method === 'POST' && ['/api/backfill', '/api/restyle', '/api/reconcile'].includes(pathname)) {
        const b = await readJsonBody(req);
        const agent = b.agent || 'all';
        const limit = Math.min(500, Math.max(1, Number.parseInt(b.limit, 10) || 10));
        let result;
        if (pathname === '/api/reconcile') result = await reconcileCodex({ apply: false });
        else if (pathname === '/api/restyle') result = await restyleSessions({ agent, limit });
        else result = await backfillSessions({ agent, limit, dryRun: b.dryRun !== false, onlyNeedsFix: b.onlyNeedsFix !== false, sessionIds: b.sessionIds });
        if (result.dryRun === false) return sendJson(res, 200, withSnapshot(result));
        const previewId = remember(previews, result.items);
        return sendJson(res, 200, { ...result, previewId });
      }
      if (req.method === 'POST' && pathname === '/api/apply-preview') {
        const { previewId, indices } = await readJsonBody(req);
        const stored = previews.get(previewId);
        if (!stored) return sendJson(res, 409, { error: '预览已失效，请刷新名单后再写入。' });
        const outdated = !Array.isArray(stored);
        const items = outdated ? stored.items : stored;
        if (!Array.isArray(indices) || !indices.length || indices.some(index => !Number.isInteger(index) ||
          !writable(items[index]))) {
          return sendJson(res, 400, { error: '选中项无效，请重新预览。' });
        }
        const selected = [...new Set(indices)].map(index => items[index]);
        if (outdated && stored.version === 'current' && !drafts.unchanged(selected)) return sendJson(res, 409, { error: '预览已更新，请刷新名单' });
        if (outdated && updating) return sendJson(res, 409, { error: '另一批旧版标题仍在处理中，请稍后再试' });
        if (!outdated) previews.delete(previewId);
        if (outdated) updating = { scanId: previewId, agent: stored.agent, progress: { ...stored, stage: 'write', done: 0, total: selected.length } };
        try {
          const result = await applyBackfillPreview(selected, outdated ? update => Object.assign(updating.progress, update) : undefined);
          if (outdated) {
            for (const [index, item] of result.items.entries()) {
              if (item.ok && !item.skipped) selected[index].applied = true;
            }
            if (!items.some(writable)) previews.delete(previewId);
          }
          return sendJson(res, 200, withSnapshot(result));
        } finally {
          if (outdated) updating = null;
        }
      }
      if (req.method === 'POST' && pathname === '/api/restore') {
        const { snapshotId } = await readJsonBody(req);
        const snapshotPath = snapshots.get(snapshotId);
        if (!snapshotPath) return sendJson(res, 409, { error: '找不到本次写入的快照。请核对保存的快照后通过命令行还原。' });
        snapshots.delete(snapshotId);
        const result = await restoreSnapshot(snapshotPath);
        if (result.failed) snapshots.set(snapshotId, snapshotPath);
        return sendJson(res, 200, result);
      }
      if (req.method === 'GET' && pathname === '/api/logs') {
        const limit = Number(u.searchParams.get('limit') || 60);
        return sendJson(res, 200, { logs: readEventLogs(limit) });
      }
      if (req.method === 'POST' && pathname === '/api/shutdown') {
        if (updating) return sendJson(res, 409, { error: '旧版标题仍在处理中，请完成后再退出' });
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
  const stopReconciliation = startReconciliation();
  server.once('close', () => stopReconciliation?.());
  const actualPort = typeof addr === 'object' && addr ? addr.port : desiredPort;
  const url = `http://${host}:${actualPort}`;
  atomicWriteJson(UI_INFO_PATH, { url, port: actualPort, pid: process.pid, startedAt: new Date().toISOString() });

  const idleTimer = setInterval(() => {
    if (!updating && Date.now() - lastActivity > idleMs) {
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
