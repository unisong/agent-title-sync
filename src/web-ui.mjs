import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import {
  AGENT_LABELS,
  BACKUPS_DIR,
  RUNTIME_DIR,
  STATE_DB_PATH,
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
  applyRegeneratedTitle,
  backfillSessions,
  scanOutdatedTitles,
  applyBackfillPreview,
  restyleSessions,
  restoreSnapshot,
  getSyncHealth,
  reconcileCodex,
  ensureRunnerShim,
} from './engine.mjs';
import { getHooksStatus, getVerifiedHooksStatus, installAndVerifyHooks, uninstallHooks } from './hooks-installer.mjs';
import { canOpenCodexCli, codexCliCommand, openCodexCli } from './codex-cli.mjs';
import { listProviderModels, testLlmConnection } from './llm.mjs';
import { pingEndpoint as pingAgy } from './adapters/antigravity.mjs';
import { CODEX_DIR } from './adapters/codex.mjs';
import { settingsForm, settingsStyles, mountSettings, previewStyle } from './web-settings.mjs';
import { mountWebI18n } from './web-i18n.mjs';
import { preferenceSummary } from './naming.mjs';
import { titleDialog, mountTitleDialog } from './web-history.mjs';
import { updateDialog, updateStyles, mountUpdates } from './web-update.mjs';
import { openTitlePreviews, previewKey, writable } from './web-previews.mjs';
import { PACKAGE_VERSION, checkRelease, readCommit, readLocalVersion } from './version.mjs';
import { startReloadableReconciliation } from './version-watch.mjs';
import { createUpdateManager } from './update-manager.mjs';
import { restartConsole } from './update-restart.mjs';
import { serviceHealth } from './service-health.mjs';
import { enrichEventLogs } from './log-enrichment.mjs';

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
      if (!resp.ok) return null;
      const health = await resp.json();
      if (health?.ok === true && Number(health.pid) === Number(info.pid)) return info;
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
  #releaseLink { color: #9bc0ff; text-underline-offset: 3px; }
  #releaseCheck { min-width: 90px; }
  #versionDetails { line-height: 1.8; }
  #versionDetails summary { cursor: pointer; }
  .header-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .header-actions a { text-decoration: none; line-height: normal; white-space: nowrap; }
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
  input[type="text"], input[type="search"], input[type="number"], select, textarea {
    background: var(--bg); color: var(--text); border: 1px solid var(--border);
    border-radius: 7px; padding: 7px 10px; font-size: 13.5px; font-family: inherit;
  }
  input, select, textarea { min-width: 0; max-width: 100%; }
  input:focus, select:focus, textarea:focus { border-color: #82b3ff; }
  input::placeholder, textarea::placeholder { color: #8895ab; }
  button, .header-actions a {
    background: var(--surface-2); color: var(--text); border: 1px solid var(--border);
    border-radius: 7px; padding: 7px 13px; cursor: pointer; font-size: 13px; font-weight: 500;
  }
  button:hover, .header-actions a:hover { border-color: #465066; background: #262c38; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.primary:hover { background: var(--accent-hover); }
  button.danger { color: #ff9c9c; border-color: #5a2a2a; }
  button.danger:hover { background: #3a1d1d; }
  button.sm { padding: 4px 9px; font-size: 12px; }
  button:disabled, select:disabled { opacity: 0.55; cursor: not-allowed; }
  button:active:not(:disabled), .header-actions a:active { background: #244980; }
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
  #protectedTitles { margin: 8px 0 12px; }
  #protectedTitles summary { cursor: pointer; color: var(--muted); }
  #protectedList { max-height: 32vh; overflow: auto; }
  #protectedList > div { display: flex; align-items: center; gap: 12px; padding: 7px 0; border-bottom: 1px solid var(--border); }
  #protectedList span { flex: 1; overflow-wrap: anywhere; }
  .duplicate-detail button { margin-left: 6px; }
  .duplicate-detail .title-main { color: #b3d1ff; }
  dialog { width: min(600px, calc(100% - 24px)); max-height: 90dvh; border: 1px solid var(--border); border-radius: var(--radius); padding: 18px; background: var(--surface); color: var(--text); }
  dialog[open] { display: flex; flex-direction: column; gap: 10px; }
  dialog::backdrop { background: rgb(0 0 0 / 55%); }
  dialog .toolbar { justify-content: flex-end; margin: 4px 0 0; }
  .actions-cell summary, .card > summary { cursor: pointer; }
  .actions-cell summary { font-size: 13px; color: var(--muted); padding: 5px; }
  .actions-cell details[open] > div { display: grid; gap: 6px; margin-top: 4px; }
  #logsContainer { max-height: 45vh; overflow: auto; margin-top: 10px; }
  #attentionFilters button:disabled { display: none; }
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
  #bfContainer .comparison tr:has(.bf-chk:checked) td { background: rgb(119 173 255 / 15%); }
  .comparison th:first-child { width: 92px; }
  .comparison th:nth-child(2) { width: 17%; }
  .comparison th:last-child { width: 22%; }
  .comparison td:nth-child(4) { font-weight: 500; }
  .comparison td:last-child .note { font-size: 12px; line-height: 1.45; }
  .comparison td:nth-child(2) { word-break: normal; }
  #outdatedSummary { flex: 1 1 250px; }
  #outdatedActions { margin-bottom: 8px; }
  #outdatedInfo { margin-bottom: 10px; }
  #outdatedActions select { max-width: 100%; }
  #batchControls button[aria-pressed="true"] { border-color:var(--accent); background:color-mix(in srgb,var(--accent) 18%,var(--surface)); }
  #batchProgress progress { flex:1; min-width:100px; accent-color:var(--accent); }
  #batchProgress span { font-variant-numeric:tabular-nums; }
  #snapshots .note { overflow-wrap:anywhere; }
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
  #codexSetup { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; min-height: 100px; border-left: 3px solid #d5a94c; }
  #codexSetup[data-step="test"] { border-left-color: #77adff; }
  #codexSetup[data-step="done"] { border-left-color: var(--ok); }
  #codexSetup > div:first-child { flex: 1 1 440px; min-width: 0; }
  #codexHint { margin-top: 4px; color: #b8c3d6; }
  #codexSetup .switch-row { gap: 8px; }
  #codexSetup details { flex: 1 0 100%; min-width: 0; max-width: 100%; }
  #codexSetup summary { cursor: pointer; color: #b8c3d6; }
  #codexCommand { flex: 1 1 320px; user-select: all; overflow-wrap: anywhere; }
  #codexLaunchStatus:not(:empty) { margin-top: 6px; }
  #codexOpen { min-width: 138px; }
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
  ${settingsStyles}
  ${updateStyles}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <h1>Agent Title Sync</h1>
      <p>${pageVersion.version === 'unknown' ? '版本未知' : 'v' + pageVersion.version} · <span id="versionStatus" role="status">正在核对本机版本…</span>
        <button id="headerUpdate" type="button" aria-haspopup="dialog">检查更新</button>
      </p>
    </div>
    <div class="header-actions">
      <span id="globalBadge" class="pill"><span class="dot muted"></span><span>加载中...</span></span>
      <button onclick="refreshAll()">刷新</button>
      <button onclick="switchTab('hooks')">诊断</button>
      <button id="langToggle" type="button" title="Switch language / 切换语言">EN</button>
      <a href="https://github.com/unisong/agent-title-sync" target="_blank" rel="noopener noreferrer" title="在新标签页打开 unisong/agent-title-sync">GitHub 仓库 <span aria-hidden="true">↗</span></a>
    </div>
  </header>

  <nav class="tabs">
    <button class="tab active" data-tab="sessions" onclick="switchTab('sessions')">会话</button>
    <button class="tab" data-tab="config" onclick="switchTab('config')">设置</button>
  </nav>

  <aside class="card" id="codexSetup" aria-labelledby="codexHeading" hidden>
    <div role="status">
      <strong id="codexHeading"></strong>
      <div id="codexHint" class="note"></div>
      <div id="codexPending" class="note"></div>
      <div id="codexLaunchStatus" class="note"></div>
    </div>
    <div class="switch-row">
      <button class="primary" id="codexInstall" onclick="manageHooks('install','codex')" hidden>挂载 Codex 钩子</button>
      <button class="primary" id="codexOpen" hidden>打开 Codex CLI</button>
      <button id="codexCopy" hidden>复制 /hooks</button>
      <button id="codexRecheck" onclick="loadHooks()">重新检查</button>
      <button id="codexDone" hidden>完成</button>
    </div>
    <details id="codexReviewHelp" hidden>
      <summary>第一项 Review hooks 怎么看？</summary>
      <p class="note">每行是一种触发时机。Installed 是已安装数，Active 是已启用数，Review 是待审核数。只看 Review 大于 0 的行，用方向键选中，按 Enter 查看命令，核对 Agent Title Sync 后按提示信任。</p>
      <div class="note">UserPromptSubmit 是发送消息，PermissionRequest 是等待授权，Stop 是本轮结束，Interrupt 是中断。完成后按 Esc 返回。</div>
    </details>
    <details id="codexManual" hidden>
      <summary>在 PowerShell 中手动启动</summary>
      <div class="switch-row"><code id="codexCommand"></code><button class="sm" id="codexCopyCommand">复制启动命令</button></div>
    </details>
  </aside>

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
        <select id="fStatus" aria-label="筛选进度或标题保护" onchange="selectAttention('')">
          <option value="all">全部状态</option>
          <option value="protected">标题受保护</option>
          <option value="unverified">标题来源待核实</option>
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
        <button onclick="switchTab('backfill')">整理已有标题</button>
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
          <strong>客户端与同步诊断</strong>
          <span id="llmInfo" class="mono" style="margin-left:10px"></span>
        </div>
        <div class="switch-row">
          <button onclick="switchTab('config')">设置摘要模型</button>
        </div>
      </div>
      <div id="healthResult" class="note"></div>
      <div id="hookResults" class="results" role="status"></div>
    </div>
    <div class="card">
      <div class="toolbar between"><h2>Codex 同步诊断</h2><button onclick="checkMissing()">检查遗漏状态</button></div>
      <div id="syncHealth" class="results note"></div>
    </div>
    <div id="hooksGrid" class="grid"></div>
    <div class="card">
      <div class="toolbar between">
        <h2>版本与更新</h2>
        <div class="switch-row">
          <a id="releaseLink" href="https://github.com/unisong/agent-title-sync/releases/latest" target="_blank" rel="noopener noreferrer">下载正式版</a>
          <button id="rollbackOpen" type="button" aria-haspopup="dialog" hidden>回退版本</button>
          <button id="releaseCheck" type="button" aria-haspopup="dialog" title="查询 GitHub 最新正式版">检查更新</button>
        </div>
      </div>
      <div class="note" id="releaseResult" role="status">尚未检查 GitHub 正式版</div>
      <div class="note" id="updateHealth"></div>
      <div class="notice" id="updateNotice" hidden></div>
      <div class="note" id="updateHistory" hidden></div>
      <details class="note" id="versionDetails"><summary>本机版本详情</summary><div class="results mono" id="buildInfo"></div></details>
    </div>
    <details class="card" ontoggle="if (this.open) loadLogs()"><summary>最近的同步记录</summary><div class="results mono" id="logsContainer"></div></details>
    <details class="card"><summary>高级操作</summary>
      <div class="switch-row" style="margin-top:12px">
        <button onclick="manageHooks('install','all')">全部挂载或修复</button>
        <button class="danger" onclick="manageHooks('uninstall','all')">全部卸载</button>
        <button class="danger" onclick="shutdownPanel()">退出面板</button>
      </div>
    </details>
  </section>

  <!-- Tab 3: Config -->
  <section id="tab-config" class="panel">
    ${settingsForm}
  </section>

  <!-- Tab 4: Backfill & Logs -->
  <section id="tab-backfill" class="panel">
    <style>
      @media (max-width:720px) {
        #tab-backfill #bfContainer { max-height:none; overflow:visible; }
        #tab-backfill #bfContainer .comparison { display:block; min-width:0; table-layout:auto; }
        #tab-backfill #bfContainer .comparison thead { display:none; }
        #tab-backfill #bfContainer .comparison tbody,
        #tab-backfill #bfContainer .comparison tr { display:block; width:100%; }
        #tab-backfill #bfContainer .comparison tr { padding:8px 0; border-bottom:1px solid var(--border); }
        #tab-backfill #bfContainer .comparison td { display:grid; grid-template-columns:minmax(66px,.36fr) minmax(0,1fr); gap:8px; width:100%; padding:6px 0; }
        #tab-backfill #bfContainer .comparison td:first-child { display:flex; flex-wrap:wrap; gap:6px 12px; padding-bottom:2px; }
        #tab-backfill #bfContainer .comparison td:empty { display:none; }
        #tab-backfill #bfContainer .comparison td::before { content:attr(data-label); color:var(--muted); font-size:12px; }
        #tab-backfill #bfContainer .comparison td:first-child::before { content:none; }
        #tab-backfill #bfContainer .comparison td .mono { overflow-wrap:anywhere; }
      }
    </style>
    <div class="card">
      <div class="toolbar between" style="margin-bottom:12px">
        <div>
          <h2>整理已有标题</h2>
          <p class="note" id="batchHint">扫描和恢复预览不会调用模型。</p>
        </div>
        <label class="check" id="batchAgentField">客户端 <select id="bfAgent" aria-label="整理哪个客户端"></select></label>
      </div>
      <div class="toolbar" id="batchControls" role="group" aria-label="整理方式">
        <button data-batch-mode="full">按当前设置全部重新生成</button>
        <button data-batch-mode="outdated">仅更新旧版标题</button>
        <button data-batch-mode="restyle">仅调整标题样式</button>
        <button id="btnPreviewBf" onclick="previewBackfill()">刷新名单</button>
      </div>
      <div class="toolbar" id="batchProgress" hidden>
        <span id="progressText" role="status"></span>
        <progress id="progressBar" aria-label="批量整理进度"></progress>
        <button id="pauseBatch" onclick="pauseBatchGeneration()">暂停</button>
      </div>
      <div class="toolbar" id="outdatedActions" hidden>
        <span id="outdatedSummary" role="status"></span>
        <select id="previewVersion" aria-label="已保存的标题预览" hidden><option value="current">当前预览</option></select>
        <button class="primary" id="generateAll" onclick="outdatedBatch('regenerate')" hidden>生成全部预览</button>
        <button class="primary" id="resumeBatch" onclick="outdatedBatch('resume')" hidden>继续生成</button>
        <button id="previewOutdated" onclick="outdatedBatch('preview')">为缺少预览的标题生成建议</button>
        <button id="retryOutdated" onclick="outdatedBatch('retry')">重试失败项</button>
        <button id="staleOutdated" onclick="outdatedBatch('stale')" hidden>重新生成失效预览</button>
      </div>
      <div id="outdatedInfo" class="note" hidden></div>
      <details id="protectedTitles" hidden>
        <summary></summary>
        <div id="protectedList"></div>
      </details>
      <div id="bfContainer" class="table-wrap" aria-live="polite"></div>
      <div class="toolbar between batch-actions">
        <span id="batchSummary" class="results note" role="status"></span>
        <button class="primary" id="btnApplyBf" onclick="applyBackfill()" disabled>采用所选预览</button>
      </div>
      <div id="snapshots" class="results" aria-live="polite"></div>
    </div>
  </section>
</div>
${titleDialog}
${updateDialog}
<dialog id="candidateDialog" aria-labelledby="candidateHeading">
  <h2 id="candidateHeading">采用新标题？</h2>
  <div class="title-comparison"><div class="note">当前标题</div><div class="title-main" id="candidateOriginal"></div></div>
  <div class="title-comparison"><div class="note">AI 建议</div><div class="title-main" id="candidateSuggestion"></div></div>
  <form method="dialog" class="toolbar"><button value="cancel" autofocus>保留原名</button><button value="adopt" class="primary">采用新标题</button></form>
</dialog>
<div id="toast" class="toast" role="status"></div>

<script>
const AGENT_NAMES = ${JSON.stringify(AGENT_LABELS)};
const ATTENTION_LABELS = ${JSON.stringify(attentionLabels)};
const STATUS_LABELS = { running:'⏳ 进行中', waiting:'⏸️ 待确认', permission:'🔐 待授权', review:'📋 待验收', done:'✅ 已完成', error:'❌ 异常', interrupted:'⏹️ 已中断', unknown:'⚪ 未知状态', none:'无标记' };
const get = id => document.getElementById(id);
const openTitleDialog = (${mountTitleDialog})({ get, esc, api, toast, reload: refreshAfterSessionEdit, rename: promptRename });
const { loadConfigUI, hasUnsavedSettings } = (${mountSettings})({api, toast, confirmAction, updateGlobalBadge, onSaved() { invalidateTitlePreview(); loadHooks(); refreshUpdateStatus(true); }, agents:AGENT_NAMES, presets:${JSON.stringify(PREFIX_PRESETS)}});
let pageOffset = 0;
let requestVersion = 0;
let attention = '';
let sessionsLoading = false;
let sessionsEditing = 0;
let lastSessionQuery = '';
let lastSessionRows = '';
let lastSessionRefresh = 0;
let hookRevision = 0;
let changingHooks = false;
let previewId = '';
let pendingPreview;
let outdatedScan;
let batchMode = readPreference('batchMode', 'full');
if (!['full', 'outdated', 'restyle'].includes(batchMode)) batchMode = 'full';
const usesModel = () => batchMode === 'outdated' || batchMode === 'full';
const selectedChoices = new Set(readPreference('selected', []));
let batchViewReady = false;
let activePreviewItems = [];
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
function choiceKey(item, kind = 'apply') {
  return (item.candidateId || JSON.stringify([batchMode, item.agent, item.sessionId, item.variant, item.oldTitle, item.newTitle, item.titleRule])) + ':' + kind;
}
function rememberChoice(item, checked, kind = 'apply', persist = true) {
  const key = choiceKey(item, kind);
  if (checked) selectedChoices.add(key);
  else selectedChoices.delete(key);
  if (persist) savePreference('selected', [...selectedChoices].slice(-4000));
}
get('bfAgent').addEventListener('change', () => {
  savePreference('agent', get('bfAgent').value);
  resetBatch();
  previewBackfill();
});
get('previewVersion').addEventListener('change', () => outdatedBatch());
document.querySelectorAll('[data-batch-mode]').forEach(button => button.addEventListener('click', () => {
  if (pendingPreview) return toast('上一批仍在处理中，请稍后再试。');
  if (batchMode === button.dataset.batchMode) return;
  batchMode = button.dataset.batchMode;
  savePreference('batchMode', batchMode);
  resetBatch();
  batchViewReady = true;
  previewBackfill();
}));
resetBatch();

function confirmAction(message) {
  return confirm(translate(message));
}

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
  const parent = name === 'backfill' ? 'sessions' : name === 'hooks' ? 'config' : name;
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === parent));
  document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
  if (name === 'hooks') { checkVersion(); loadHooks(); refreshUpdateStatus(); }
  if (name === 'config') loadConfigUI();
  if (name === 'backfill') openBatch();
  if (name === 'sessions') return loadSessions();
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
    !document.querySelector('dialog[open]') && !get('sessionsBody').querySelector('select:focus,button:focus,summary:focus,.actions-cell details[open]') &&
    window.getSelection()?.isCollapsed !== false && sessionQuery() === lastSessionQuery;
}

function refreshAfterSessionEdit() {
  batchViewReady = false;
  return loadSessions(pageOffset, false, true);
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
    if (!data.sessions.length && pageOffset > 0) return loadSessions(pageOffset - pageLimit(), quiet, preserve);
    const rows = [...tbody.rows];
    const visible = preserve && window.scrollY > 0 ? rows.filter(row => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > 0 && rect.top < window.innerHeight;
    }).map(row => ({ key: row.dataset.key, top: row.getBoundingClientRect().top })) : [];
    const focused = tbody.contains(document.activeElement) ? document.activeElement : null;
    const focusedKey = focused?.closest('tr')?.dataset.key;
    const focusedAction = focused?.dataset.action;
    lastSessionRefresh = Date.now();
    refreshState.textContent = '更新于 ' + new Date(lastSessionRefresh).toLocaleTimeString('zh-CN', { hour12: false });
    refreshState.title = '总览可见时每 20 秒自动更新';
    get('duplicateCount').textContent = data.duplicateCount ?? 0;
    for (const button of get('attentionFilters').querySelectorAll('button')) {
      button.querySelector('span').textContent = data.counts[button.dataset.attention] ?? 0;
      button.disabled = button.dataset.attention !== 'attention' && button.dataset.attention !== attention && !data.counts[button.dataset.attention];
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
    const expanded = new Set([...tbody.querySelectorAll('.title-cell details[open]')].map(block => block.closest('tr').dataset.key));
    const menus = new Set([...tbody.querySelectorAll('.actions-cell details[open]')].map(block => block.closest('tr').dataset.key));
    const nextBody = document.createElement('tbody');
    nextBody.innerHTML = data.sessions.map((s, index) => {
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
          \${s.locked ? '<div class="note">标题受保护 · ' + esc(s.lockReason) + '</div>' : ''}
          \${s.titleRecovery === 'verify' ? '<div class="note">后台会复核标题来源，确认是自动标题后再生成摘要。</div>'
            : s.locked && !s.offline && ['unknown', 'pending'].includes(s.titleOrigin) ? '<div class="note">缺少自动命名记录。确认可以改名时，在「更多」里选择「未锁定」，再点「AI 重算」。</div>' : ''}
          \${s.titleRecovery === 'pending' && progress !== 'running' ? '<div class="note">首次摘要待补算</div>' : ''}
          \${s.titleRecovery === 'exhausted' ? '<div class="note">已达后台补算次数上限，可在「更多」里点「AI 重算」。</div>' : ''}
          \${taskDetail(s)}
          \${duplicateDetail(s)}
          \${lengths.length && !s.locked ? '<details class="note"' + (expanded.has(key) ? ' open' : '') + '><summary>标题候选</summary>' + lengths.map(esc).join('<br>') + '</details>' : ''}
          \${s.lastWriteError ? '<div class="issue">' + esc(s.lastWriteError) + '</div>' : ''}
          \${s.lastHookModelError && !s.lastWriteError ? '<div class="issue">摘要生成失败，' + esc(s.lastHookModelError) + '</div>' : ''}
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
            <details\${menus.has(key) ? ' open' : ''}><summary>更多</summary><div>
            <button class="sm" data-action="history" aria-haspopup="dialog">标题历史</button>
            <button class="sm" data-action="regenerate" \${s.locked || blocked?'disabled title="请先解锁标题并确认客户端在线"':''}>AI 重算</button>
            <select data-action="lock" aria-label="名称保护" title="\${esc(reason + (s.lockReason ? ' · ' + s.lockReason : ''))}" \${s.offline?'disabled':''}>
              <option value="unlocked" \${!s.locked && !s.fullyLocked?'selected':''}>未锁定</option>
              <option value="text" \${s.locked && !s.fullyLocked?'selected':''}>锁定正文</option>
              <option value="full" \${s.fullyLocked?'selected':''}>完全锁定</option>
            </select>
            </div></details>
          </div>
        </td>
      </tr>\`;
    }).join('');
    const previous = new Map(rows.map(row => [row.dataset.key, row]));
    const next = new Map();
    for (const row of [...nextBody.rows]) {
      const key = row.dataset.key;
      const old = previous.get(key);
      const current = old && old.isEqualNode(row) && [...old.querySelectorAll('select')].every(select =>
        select.value === row.querySelector('[data-action="' + select.dataset.action + '"]').value) ? old : row;
      current.dataset.index = String(next.size);
      const at = tbody.rows[next.size];
      if (at && at === old && current !== old) old.replaceWith(current);
      else if (current !== at) tbody.insertBefore(current, at || null);
      next.set(key, current);
    }
    while (tbody.rows.length > next.size) tbody.deleteRow(-1);
    if (focusedAction && !focused.isConnected) {
      const target = next.get(focusedKey)?.querySelector('[data-action="' + focusedAction + '"]');
      target?.focus({ preventScroll: true });
    }
    const anchor = visible.find(item => item.key === focusedKey && next.has(item.key)) || visible.find(item => next.has(item.key));
    if (anchor) {
      window.scrollBy(0, next.get(anchor.key).getBoundingClientRect().top - anchor.top);
    }
    tbody.onchange = tbody.onclick = async event => {
      const control = event.target;
      if (event.type === 'click' && !control.matches('button[data-action]')) return;
      if (!control.dataset.action) return;
      const item = data.sessions[control.closest('tr').dataset.index];
      sessionsEditing++;
      try {
        if (control.dataset.action === 'history' || control.dataset.action === 'duplicate') await openTitleDialog(item, control.dataset.action === 'history');
        if (control.dataset.action === 'status') await quickStatus(item, control.value);
        if (control.dataset.action === 'lock') await toggleLock(item, control.value);
        if (control.dataset.action === 'rename') await promptRename(item);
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

function sessionTarget(item) {
  return { agent: item.agent, sessionId: item.id, variant: item.variant, eventId: item.eventId, currentTitle: item.storedTitle ?? item.title };
}

async function promptRename(item) {
  const currentCore = item.coreTitle || item.title || '';
  const next = prompt(translate('输入新名称。保存后将锁定文字，只更新状态图标。'), currentCore);
  if (next === null || !next.trim() || next.trim() === currentCore) return;
  try {
    const res = await api('/api/sessions/rename', { method: 'POST', body: { ...sessionTarget(item), title: next.trim(), lock: true } });
    toast(res.ok ? ('已更新：' + res.title) : ('写入失败：' + res.error));
    await refreshAfterSessionEdit();
  } catch (e) { toast('失败：' + e.message); }
}

async function quickStatus(item, status) {
  try {
    const res = await api('/api/sessions/rename', { method: 'POST', body: { ...sessionTarget(item), status } });
    toast(res.ok ? ('状态已切换：' + res.title) : ('切换失败：' + res.error));
  } catch (e) { toast('失败：' + e.message); }
  finally { await refreshAfterSessionEdit(); }
}

async function toggleLock(item, value) {
  try {
    const result = await api('/api/sessions/lock', { method: 'POST', body: { ...sessionTarget(item), locked: value !== 'unlocked', fullyLocked: value === 'full' } });
    if (!result.ok) throw new Error(result.error || '锁定失败');
    toast({ unlocked: '已解除锁定', text: '已锁定正文，仍会同步进度', full: '已锁定正文和进度' }[value]);
    if (value === 'unlocked' && ['protected', 'unverified'].includes(get('fStatus').value) && sessionQuery() === lastSessionQuery) {
      batchViewReady = false;
      return locateSession(sessionTarget(item), 'regenerate');
    }
  } catch (e) { toast('失败：' + e.message); }
  await refreshAfterSessionEdit();
}

async function locateSession(item, action) {
  get('fAgent').value = item.agent;
  get('fQuery').value = item.sessionId;
  get('fStatus').value = 'all';
  get('onlyDuplicates').checked = false;
  attention = '';
  for (const button of get('attentionFilters').querySelectorAll('button')) button.setAttribute('aria-pressed', 'false');
  pageOffset = 0;
  await switchTab('sessions');
  const key = JSON.stringify([item.agent, item.sessionId, item.variant]);
  const row = [...get('sessionsBody').rows].find(row => row.dataset.key === key);
  if (row) {
    row.querySelector('.actions-cell details').open = true;
    row.querySelector('[data-action="' + action + '"]').focus();
  }
}

async function regenOne(agent, id, btn, variant) {
  if (hasUnsavedSettings()) return toast('请先保存设置，再生成候选标题。');
  if (document.querySelector('[data-action="regenerate"][aria-busy]')) return toast('正在生成候选，请稍候');
  btn.setAttribute('aria-busy', 'true');
  btn.disabled = true; btn.textContent = '生成中…';
  try {
    const res = await api('/api/sessions/regenerate', { method: 'POST', body: { agent, sessionId: id, variant } });
    if (!res.ok) return toast(res.error);
    if (res.oldTitle === res.newTitle) return toast('AI 建议与当前标题相同。');
    const dialog = get('candidateDialog');
    get('candidateOriginal').textContent = res.oldTitle || '（无标题）';
    get('candidateSuggestion').textContent = res.newTitle;
    dialog.returnValue = '';
    dialog.showModal();
    await new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
    if (dialog.returnValue !== 'adopt') return;
    const result = await api('/api/sessions/adopt', { method: 'POST', body: { candidateId: res.candidateId } });
    toast(result.ok ? '已采用新标题' : result.error);
    await refreshAfterSessionEdit();
  } catch (e) { toast('失败：' + e.message); }
  finally { btn.removeAttribute('aria-busy'); btn.disabled = false; btn.textContent = 'AI 重算'; }
}

function showCodexSetup(hook, config, health, canOpen, command, cliRunning) {
  const panel = get('codexSetup');
  const settings = config.agents.codex;
  const mode = settings.protectionMode ?? config.protectionMode;
  const active = config.enabled && settings.enabled && mode !== 'manual' &&
    ((settings.autoRename && mode !== 'status-only') || (settings.statusPrefix && (settings.prefixStyle ?? config.prefixStyle) !== 'off'));
  const ready = hook.status === 'installed';
  const previousStep = panel.dataset.step;
  const sinceInstall = time => !!time && new Date(time).getTime() >= (hook.configuredAt || 0);
  const triggered = sinceInstall(health?.lastHookAt);
  const written = triggered && !!health.lastHookWriteAt && !health.lastHookError;
  const expectSummary = settings.autoRename && mode !== 'status-only' && config.llm.enabled;
  const success = expectSummary ? health?.lastSuccessfulSummaryAt : health?.lastSuccessfulWriteAt;
  const failure = triggered && (health.lastHookError || (expectSummary && health.lastHookModelError));
  const lastSuccess = health?.lastHookError ? health.lastSuccessfulWriteAt : success;
  const repeated = failure && sinceInstall(health.otherHookFailureAt) && new Date(health.otherHookFailureAt) > new Date(lastSuccess || 0);
  const complete = ready && written && !failure && (!expectSummary || health.lastHookHasSummary);
  const established = triggered && sinceInstall(success) && !repeated;
  panel.hidden = !active || hook.status === 'unavailable' || (ready && (
    (triggered && health.lastHookLocked && !health.lastHookError) || (complete ? !previousStep : established)));
  if (panel.hidden) {
    delete panel.dataset.step;
    get('codexLaunchStatus').textContent = '';
    return;
  }
  get('codexDone').hidden = !complete;
  get('codexRecheck').hidden = complete;
  const repair = hook.status === 'not_installed' || (hook.status === 'partial' && !hook.verification) || hook.needsRepair;
  const review = ['untrusted', 'disabled', 'partial'].includes(hook.status) && !repair;
  panel.dataset.step = ready ? 'test' : repair ? 'install' : 'review';
  const labels = { not_installed: '尚未挂载', partial: '部分钩子未加载', untrusted: '等待信任', disabled: '有钩子被禁用',
    unverified: '待核验', error: '配置异常', installed: '等待首次触发' };
  if (triggered) labels.installed = health.lastHookError ? '已触发，写入失败' : '已触发，等待标题写入';
  if (written && expectSummary) labels.installed = '已更新进度，等待 AI 标题';
  if (triggered && expectSummary && health.lastHookModelError) labels.installed = '已触发，摘要生成失败';
  const count = hook.expectedCount ? ' · ' + hook.trustedEnabledCount + '/' + hook.expectedCount + ' 已信任并启用' : '';
  get('codexHeading').textContent = 'Codex 自动同步 · ' + (labels[hook.status] || hook.status) + count;
  let hint = hook.detail;
  if (ready) hint = triggered ? (health.lastHookError || '最近触发于 ' + fmtTime(health.lastHookAt) + '。可在诊断中查看写入记录。')
    : '可以关闭 CLI。回到 Codex 桌面端，新建会话并发送一条具体任务。若仍无触发记录，请完全退出并重新打开 Codex。';
  if (ready && written && expectSummary) hint = '请发送一条具体任务。自动命名按设置的轮次运行，已有会话可通过「更多 → AI 重算」预览。';
  if (ready && triggered && expectSummary && health.lastHookModelError) {
    hint = health.lastHookModelError + '。请在「设置 → AI 摘要模型」中分别测试已配置的模型，再通过「更多 → AI 重算」重试。';
  }
  if (complete) {
    panel.dataset.step = 'done';
    get('codexHeading').textContent = expectSummary ? 'Codex 自动同步 · AI 标题已保存到本机' : 'Codex 自动同步 · 进度已更新';
    hint = '已收到 Codex 钩子事件 · ' + fmtTime(health.lastHookWriteAt) + '。桌面侧栏如仍显示旧标题，可切换会话刷新。';
    if (previousStep !== 'done' && get('tab-sessions').classList?.contains('active')) loadSessions(pageOffset, true);
  }
  if (repair) hint = hook.detail || '挂载后，Codex 会要求你审核 4 个标题钩子。';
  if (review) {
    const cli = canOpen ? '' : '在终端运行 codex。';
    const action = hook.status === 'partial' ? '检查钩子功能是否已开启' : hook.status === 'disabled'
      ? '启用 Agent Title Sync 并审核待信任项' : '逐项审核并信任 Agent Title Sync';
    hint = cli + '选择 Review hooks 并按 Enter，或在 Codex 输入框键入 /hooks。用方向键和 Enter ' + action + '。';
    if (hook.onlyTitleHooksPending) hint = cli + '确认待审项都属于 Agent Title Sync 后，选第 2 项 Trust all and continue，按 Enter 一次信任。返回这里确认 4/4。已进入对话可输入 /hooks。';
    if (hook.unnamedEvents?.length) hint += '旧版显示为 Unnamed hook，请核对命令中的 .agent-title-sync/run.mjs。';
  }
  const listEvents = (items, label) => items?.length ? label + ' ' + items.map(name => name[0].toUpperCase() + name.slice(1)).join('、') : '';
  get('codexPending').textContent = review ? [listEvents(hook.untrustedEvents, '待信任'), listEvents(hook.disabledEvents, '已禁用'),
    listEvents(hook.missingEvents, '未加载')].filter(Boolean).join(' · ') : '';
  get('codexReviewHelp').hidden = !review;
  get('codexManual').hidden = !review || !command;
  get('codexCommand').textContent = command || '';
  const launchStatus = get('codexLaunchStatus');
  if (!review) launchStatus.textContent = '';
  else if (!get('codexOpen').disabled && cliRunning === false) {
    launchStatus.className = 'issue';
    launchStatus.textContent = 'Codex CLI 已退出，审核尚未完成。可重新打开，若再次闪退，请在 PowerShell 运行下方命令查看报错。';
    get('codexManual').open = true;
  } else if (cliRunning) {
    launchStatus.className = 'note';
    launchStatus.textContent = '终端正在运行，管理台会自动检查审核结果。';
  }
  get('codexHint').textContent = hint || '请在诊断中检查 Codex 钩子。';
  get('codexInstall').hidden = !repair;
  get('codexInstall').textContent = hook.status === 'not_installed' ? '挂载 Codex 钩子' : '修复 Codex 钩子';
  get('codexOpen').hidden = !review || !canOpen;
  get('codexCopy').hidden = !review && hook.status !== 'unverified';
}

get('codexDone').onclick = () => {
  get('codexSetup').hidden = true;
  delete get('codexSetup').dataset.step;
};

get('codexCopyCommand').onclick = async () => {
  try { await navigator.clipboard.writeText(get('codexCommand').textContent); toast('已复制，请粘贴到 PowerShell'); }
  catch { toast('请选中并复制下方启动命令'); }
};

get('codexCopy').onclick = async () => {
  try { await navigator.clipboard.writeText('/hooks'); toast('已复制 /hooks，请粘贴到 Codex CLI'); }
  catch { toast('请在 Codex CLI 中手动输入 /hooks'); }
};

get('codexOpen').onclick = async event => {
  const button = event.currentTarget;
  const message = get('codexLaunchStatus');
  button.disabled = true;
  button.textContent = '正在启动…';
  message.className = 'note';
  message.textContent = '正在核对 Codex 并检查终端启动结果…';
  try {
    const result = await api('/api/codex/open-cli', { method: 'POST', body: {}, signal: AbortSignal.timeout(25000) });
    if (button.hidden) return;
    message.textContent = result.alreadyRunning ? 'Codex CLI 已在运行，请切回终端继续审核。' : '已打开 Codex CLI，管理台会自动检查审核结果。';
    get('codexManual').open = false;
    get('codexSetup').dataset.cliRunning = 'true';
  } catch (error) {
    if (button.hidden) return;
    message.className = 'issue';
    message.textContent = error.name === 'TimeoutError' ? '启动检查超时，请查看终端或使用下方命令。' : error.message;
    get('codexManual').open = true;
  } finally { button.disabled = false; button.textContent = '打开 Codex CLI'; }
};

async function loadHooks(automatic = false) {
  if (changingHooks) return;
  const revision = ++hookRevision;
  const button = get('codexRecheck');
  button.disabled = true;
  if (!automatic) button.textContent = '检查中…';
  try {
    const diagnostics = get('tab-hooks').classList.contains('active');
    const query = new URLSearchParams({ scope: diagnostics ? 'all' : 'codex', auto: String(automatic) });
    const data = await api('/api/status?' + query, { signal: AbortSignal.timeout(20000) });
    if (revision === hookRevision) {
      renderHooks(data);
      if (diagnostics) get('hookResults').textContent = '';
    }
  } catch (e) { if (revision === hookRevision) toast('读取状态失败，' + e.message); }
  finally {
    if (revision === hookRevision) {
      button.disabled = false;
      button.textContent = '重新检查';
    }
  }
}

function renderHooks(data) {
    updateGlobalBadge(data.config);
    const health = data.syncHealth?.codex;
    const panel = get('codexSetup');
    panel.dataset.revision = data.setupRevision || '';
    panel.dataset.writeRevision = data.writeRevision || '';
    panel.dataset.cliRunning = String(data.cliRunning);
    showCodexSetup(data.hooks.codex, data.config, health, data.canOpenCodexCli, data.codexCommand, data.cliRunning);
    if (!data.agy) return;
    const { baseUrl, model, fallbackModel } = data.config.llm;
    document.getElementById('llmInfo').textContent = [baseUrl, [model, fallbackModel].filter(Boolean).join(' → ')].filter(Boolean).join(' · ');
    const agyNote = data.agy?.ok
      ? ('Antigravity 本地 RPC 已连接 (' + data.agy.address + ')')
      : ('Antigravity 本地 RPC 离线，请启动 Antigravity 后刷新。');
    document.getElementById('healthResult').textContent = agyNote;
    const when = timestamp => timestamp ? fmtTime(timestamp) : '暂无记录';
    get('syncHealth').textContent = health ? [
      (health.lastHookAt ? '上次触发 ' + when(health.lastHookAt) : '尚未收到 Codex 钩子事件') + '   ·   上次写入 ' + when(health.lastWriteAt),
      health.lastHookAt ? (health.lastHookError ? '本次钩子写入失败，' + health.lastHookError : health.lastHookWriteAt ? '本次钩子写入 · ' + when(health.lastHookWriteAt) : '本次钩子尚无写入记录') : '',
      health.lastHookAt && !health.lastHookLocked && (health.lastHookModelError ? '摘要生成失败，' + health.lastHookModelError
        : health.lastHookHasSummary ? '最近触发的会话已有 AI 标题' : '最近触发的会话尚无 AI 标题'),
      health.pending ? [health.pendingDone ? health.pendingDone + ' 条会话可补完成标记' : '',
        health.pending > health.pendingDone ? (health.pending - health.pendingDone) + ' 条会话可更新其他进度' : ''].filter(Boolean).join(' · ') : '暂无待补进度',
      health.pendingTitles ? health.pendingTitles + ' 条首次摘要待核实或补算' : '',
      '最近模型耗时 ' + (health.lastModelMs == null ? '尚未记录' : health.lastModelMs + ' ms'),
      health.desktop === 'verified' ? '桌面侧栏已验证' : '桌面侧栏尚未核验。写入成功后，客户端可能尚未刷新。',
      health.lastError ? '最近异常 ' + when(health.lastErrorAt) + '   ' + health.lastError : '',
    ].filter(Boolean).join('\\n') : '暂无诊断记录';

    const grid = document.getElementById('hooksGrid');
    grid.innerHTML = Object.values(data.hooks).map(h => {
      const dotCls = h.status === 'installed' ? 'ok' : ['partial','unverified','untrusted'].includes(h.status) ? 'warn' : h.status === 'unavailable' ? 'muted' : 'err';
      const stText = { installed:'已挂载', partial:'部分挂载', untrusted:'待信任', unverified:'未核实', not_installed:'未挂载', unavailable:'未检测到客户端', disabled:'已禁用', error:'配置异常' }[h.status] || h.status;
      const recheck = h.agent === 'codex' && (['untrusted','disabled','unverified'].includes(h.status) || (h.status === 'partial' && h.verification));
      return \`<div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <strong>\${esc(h.label)}</strong>
          <span class="pill"><span class="dot \${dotCls}"></span>\${stText}</span>
        </div>
        <div class="mono" style="word-break:break-all;margin-bottom:10px">\${esc(h.path || '')}</div>
        \${h.expectedCount ? '<p class="note">' + h.trustedEnabledCount + '/' + h.expectedCount + ' 条钩子已启用并受信任</p>' : ''}
        \${h.detail ? '<div style="margin-bottom:10px">' + esc(h.detail) + '</div>' : ''}
        <div style="display:flex;gap:8px">
          \${recheck ? '<button class="sm primary" onclick="loadHooks()">重新检查</button>' : ''}
          <button class="sm \${recheck ? '' : 'primary'}" onclick="manageHooks('install','\${esc(h.agent)}')">挂载 / 修复</button>
          <button class="sm danger" onclick="manageHooks('uninstall','\${esc(h.agent)}')">卸载</button>
        </div>
      </div>\`;
    }).join('');
}

async function manageHooks(action, agent) {
  if (changingHooks) return;
  if (action === 'uninstall' && !confirmAction('卸载' + (agent === 'all' ? '所有客户端' : AGENT_NAMES[agent]) + '的标题同步钩子？')) return;
  changingHooks = true;
  hookRevision++;
  get('codexRecheck').disabled = true;
  get('codexInstall').disabled = true;
  const installLabel = get('codexInstall').textContent;
  const scoped = agent === 'codex' && !get('tab-hooks').classList.contains('active');
  if (scoped) get('codexInstall').textContent = '正在挂载并核验…';
  const box = get('hookResults');
  box.className = 'results note';
  box.textContent = '正在处理钩子并核验状态…';
  try {
    const response = await api('/api/hooks', { method: 'POST', body: { action, agent, scope: scoped ? 'codex' : 'all' } });
    renderHooks(response.diagnostics);
    box.className = 'results ' + (response.ok && response.result.codex?.ready !== false ? 'success' : 'notice');
    box.textContent = Object.entries(response.result).map(([key, result]) => {
      const label = result.skipped ? '已跳过' : !result.ok ? '操作失败' : action === 'install' ? '已写入配置' : '已卸载';
      return [AGENT_NAMES[key], label, result.error || result.detail].filter(Boolean).join(' · ');
    }).join('\\n') || '没有可操作的客户端。';
    if (!get('tab-hooks').classList.contains('active') && (!scoped || !response.ok)) toast(box.textContent);
  } catch (e) { box.className = 'issue'; box.textContent = '操作失败，' + e.message; toast(box.textContent); }
  finally {
    changingHooks = false;
    if (get('codexInstall').textContent === '正在挂载并核验…') get('codexInstall').textContent = installLabel;
    get('codexInstall').disabled = false;
    get('codexRecheck').disabled = false;
    get('codexRecheck').textContent = '重新检查';
  }
}

function resetBatch() {
  previewId = '';
  activePreviewItems = [];
  batchViewReady = false;
  clearInterval(pendingPreview?.timer);
  pendingPreview = null;
  outdatedScan = null;
  const mode = batchMode;
  for (const button of document.querySelectorAll('[data-batch-mode]')) button.setAttribute('aria-pressed', button.dataset.batchMode === mode);
  get('batchAgentField').hidden = mode === 'reconcile';
  get('batchProgress').hidden = true;
  get('outdatedActions').hidden = true;
  get('outdatedInfo').hidden = true;
  get('protectedTitles').hidden = true;
  get('previewVersion').hidden = true;
  get('previewVersion').value = 'current';
  get('staleOutdated').hidden = true;
  get('staleOutdated').disabled = true;
  get('btnPreviewBf').textContent = mode === 'reconcile' ? '核对 Codex 遗漏' : '刷新名单';
  get('btnApplyBf').hidden = usesModel();
  get('btnApplyBf').disabled = true;
  get('bfContainer').replaceChildren();
  get('batchSummary').textContent = '';
  get('batchHint').textContent = {
    full: '可勾选已核实的客户端自动标题和插件生成的标题。先生成预览，再选择要采用的标题。',
    outdated: '仅列出本插件按旧规则生成的标题。要处理 Codex 自动命名的会话，请切换到「按当前设置全部重新生成」。',
    restyle: '用本地缓存调整标题和进度样式，不调用模型。',
    reconcile: '核对 Codex 已记录的会话，确认后仅补齐遗漏的状态。',
  }[mode];
}

function openBatch() {
  if (pendingPreview || (batchViewReady && !usesModel())) return;
  previewBackfill();
}

function invalidateTitlePreview() {
  const mode = batchMode;
  if (mode === 'reconcile' || pendingPreview?.action === 'apply' || (!previewId && !pendingPreview && !outdatedScan)) return;
  if (usesModel()) return outdatedBatch();
  resetBatch();
  batchBusy(false);
  get('batchSummary').textContent = '规则已更新，请重新生成预览。';
}

function needsSettingsSave() {
  if (batchMode === 'reconcile' || !hasUnsavedSettings()) return false;
  toast('请先到「设置」保存修改，再继续操作。');
  return true;
}

function checkMissing() {
  if (get('btnPreviewBf').disabled) return toast('上一批仍在处理中，请稍后再试。');
  batchMode = 'reconcile';
  resetBatch();
  switchTab('backfill');
}

function batchBusy(busy) {
  document.querySelectorAll('#bfAgent, #previewVersion, #batchControls button, #bfContainer input, #outdatedActions button, #snapshots button').forEach(control => control.disabled = busy);
  if (!busy) get('batchProgress').hidden = true;
  get('previewOutdated').disabled = busy || !document.querySelector('.bf-chk[data-kind="preview"]:checked');
  get('retryOutdated').disabled = busy || !document.querySelector('.bf-chk[data-kind="retry"]:checked');
  get('staleOutdated').disabled = busy || !document.querySelector('.bf-chk[data-kind="stale"]:checked');
  get('btnApplyBf').disabled = busy || !previewId || !document.querySelector('.bf-chk[data-kind="apply"]:checked');
}

function showOutdatedScan(result, progress = false) {
  const { items, uncertain, history = [], version = 'current' } = result;
  const total = items.length;
  if (result.error || (!progress && total && !result.scanId)) throw new Error(result.error || '扫描结果无效');
  if (!progress) {
    outdatedScan = result;
    batchViewReady = true;
  }
  const pending = items.filter(item => item.pending && !item.adopted).length;
  const adopted = items.filter(item => item.applied || item.adopted).length;
  const failed = items.filter(item => (item.ok === false || item.lastError) && !item.skipped && !item.applied).length;
  const stale = items.filter(item => item.stale).length;
  const current = version === 'current';
  const counts = result.counts;
  const available = items.filter(item => !item.applied).length;
  const remaining = result.remaining || 0;
  get('generateAll').hidden = !result.full || !available || progress || !!remaining;
  get('generateAll').textContent = '生成全部预览（' + available + '）';
  get('resumeBatch').hidden = !current || !remaining || progress;
  get('resumeBatch').textContent = '继续生成（剩余 ' + remaining + ' 条）';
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
  const ready = items.filter(item => item.ok && !item.skipped && !item.applied && !item.stale && item.newTitle).length;
  get('outdatedSummary').textContent = [result.full ? '共 ' + counts.all + ' 条，可处理 ' + total + ' 条' : '旧版标题 ' + total + ' 条',
    pending && '待生成 ' + pending + ' 条', ready && '可采用 ' + ready + ' 条', adopted && '已采用 ' + adopted + ' 条', failed && '失败 ' + failed + ' 条', stale && '已失效 ' + stale + ' 条'].filter(Boolean).join('，');
  get('previewOutdated').hidden = !current || !items.some(item => item.pending) || !!remaining;
  get('previewOutdated').textContent = '生成所选预览';
  get('retryOutdated').hidden = !current || !failed || !!remaining;
  get('retryOutdated').textContent = '重试所选失败项';
  get('staleOutdated').hidden = !current || !stale || !!remaining;
  get('staleOutdated').textContent = '重新生成所选失效预览';
  const info = get('outdatedInfo');
  const protectedTitles = get('protectedTitles');
  const protectedItems = result.protectedItems || [];
  protectedTitles.hidden = !result.full || !protectedItems.length;
  if (!protectedTitles.hidden && !progress) {
    protectedTitles.querySelector('summary').textContent = '查看 ' + protectedItems.length + ' 条受保护的标题和原因';
    const list = get('protectedList');
    list.innerHTML = protectedItems.map((item, index) => '<div><span>' + esc(item.title || '（无标题）') +
      '<br><small class="note">' + esc(AGENT_NAMES[item.agent] || item.agent) + ' · ' + esc(item.reason) +
      '</small></span><button class="sm" data-index="' + index + '">定位会话</button></div>').join('');
    list.onclick = async event => {
      const item = protectedItems[event.target.dataset.index];
      if (item) await locateSession(item, 'lock');
    };
  }
  if (result.full) notes.unshift([counts.protected && '受保护 ' + counts.protected + ' 条', counts.running && '进行中 ' + counts.running + ' 条',
    counts.offline && '离线 ' + counts.offline + ' 条', counts.excluded && '其他跳过 ' + counts.excluded + ' 条'].filter(Boolean).join('，'));
  if (remaining) notes.unshift('已暂停。继续时只处理本批未完成的会话。');
  if (!current) notes.unshift('已保存的历史预览，可勾选采用。');
  info.hidden = !notes.some(Boolean);
  info.textContent = notes.filter(Boolean).join('  ');
  for (const saved of result.snapshots || []) addSnapshot(saved);
  renderBatch(result, true);
  get('btnApplyBf').hidden = !progress && (!result.previewId || !document.querySelector('.bf-chk[data-kind="apply"]'));
  if (progress) batchBusy(true);
}

function showProgress(request, progress) {
  const writing = progress.stage === 'write';
  get('batchProgress').hidden = false;
  get('progressBar').max = progress.total || 1;
  get('progressBar').value = progress.done;
  const pausing = request.pausing || progress.pausing;
  get('progressText').textContent = (writing ? '正在写入 ' : pausing ? '等待在途请求完成 ' : '正在生成 ') + progress.done + ' / ' + progress.total;
  get('pauseBatch').hidden = writing;
  get('pauseBatch').disabled = Boolean(pausing);
}

async function pauseBatchGeneration() {
  const request = pendingPreview;
  if (!request?.scanId || request.pausing) return;
  request.pausing = true;
  get('pauseBatch').disabled = true;
  try {
    await api('/api/outdated', { method:'POST', body:{ scanId: request.scanId, action:'pause' } });
  } catch (error) {
    if (pendingPreview !== request) return;
    request.pausing = false;
    get('pauseBatch').disabled = false;
    toast(error.message);
  }
}

function selectedBatchIndices(kind) {
  return [...get('bfContainer').querySelectorAll('.bf-chk:checked')]
    .filter(control => control.dataset.kind === kind)
    .map(control => Number(control.dataset.idx))
    .sort((left, right) => left - right);
}

async function outdatedBatch(action) {
  if (action && (pendingPreview || !outdatedScan?.total || needsSettingsSave())) return;
  const agent = get('bfAgent').value;
  const version = get('previewVersion').value || 'current';
  const { scanId } = outdatedScan || {};
  const kind = { preview: 'preview', retry: 'retry', stale: 'stale' }[action];
  const selectedIndices = kind ? selectedBatchIndices(kind) : [];
  const total = action === 'regenerate' ? outdatedScan.items.filter(item => !item.applied).length : action === 'resume' ? outdatedScan.remaining : selectedIndices.length;
  const prompts = { regenerate: '将重新生成范围内全部标题的预览，成功后替换已有全量预览，原名不变', resume: '继续生成本批剩余预览，不写入',
    preview: '只为勾选的标题生成建议，不写入', retry: '只重试勾选的失败标题，保留其他预览，不写入',
    stale: '只重新生成勾选的失效预览，保留其他预览，不写入' };
  if (action && !prompts[action]) return toast('该操作已停用，请先生成预览并选择要处理的项目。');
  if (action && (!total || !confirmAction(prompts[action] + '。将调用摘要模型处理 ' + total + ' 条会话，可能产生费用。确认继续？'))) return;
  if (!action) {
    clearInterval(pendingPreview?.timer);
    if (outdatedScan?.agent !== agent) resetBatch();
    get('btnApplyBf').hidden = true;
    get('btnPreviewBf').textContent = '刷新名单';
    get('btnPreviewBf').classList.remove('primary');
    get('batchAgentField').hidden = false;
  }
  const request = { action, scanId };
  pendingPreview = request;
  batchBusy(true);
  const summary = get('batchSummary');
  summary.textContent = action ? '' : '正在核对名单和已保存的预览，不调用模型。';
  const post = body => api('/api/outdated', { method: 'POST', body });
  function follow(id, resumed) {
    request.scanId = id;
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
          showProgress(request, progress);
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
  if (action) {
    showProgress(request, { stage: 'llm', done: 0, total });
    follow(scanId, false);
  }
  try {
    const result = await post(action ? { scanId, action, indices: kind ? selectedIndices : undefined } : { agent, version, full: batchMode === 'full' });
    if (pendingPreview !== request) return;
    if (result.busy) {
      request.resumed = true;
      showOutdatedScan(result, true);
      showProgress(request, result);
      follow(result.scanId, true);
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
  const outdated = usesModel();
  previewId = preview ? result.previewId : '';
  activePreviewItems = items;
  if (!items.length) {
    box.innerHTML = outdated ? '' : '<div class="empty">' + (batchMode === 'reconcile' ? '未发现遗漏的 Codex 状态。' : '没有需要调整样式的标题。') + '</div>';
    get('batchSummary').textContent = result.error || (outdated ? '当前范围没有可整理的标题。' : '');
    return;
  }
  const canGenerate = outdated && !result.remaining && (result.version || 'current') === 'current';
  const all = preview ? '<div class="toolbar"><label class="check"><input type="checkbox" id="pickAllPending">全选待生成项</label><label class="check"><input type="checkbox" id="pickAllRetry">全选失败项</label><label class="check"><input type="checkbox" id="pickAllStale">全选失效项</label><label class="check"><input type="checkbox" id="pickAllApply">全选可采用项</label></div>' : '';
  box.innerHTML = all + '<table class="comparison"><thead><tr><th>选择</th><th>客户端</th><th>原标题</th><th>新标题预览</th><th>处理结果</th></tr></thead><tbody>' + items.map((item, index) => {
    const canApply = item.ok && !item.skipped && !item.applied && !item.pending && !item.stale && item.newTitle;
    const canRetry = canGenerate && (item.ok === false || item.lastError) && !item.skipped && !item.applied;
    const checkbox = (kind, label) => '<label class="check"><input type="checkbox" class="bf-chk" data-kind="' + kind + '"' +
      (selectedChoices.has(choiceKey(item, kind)) ? ' checked' : '') + ' data-idx="' + index + '" aria-label="' + label + ' ' + esc(item.oldTitle || '空标题') + '"><span>' + label + '</span></label>';
    const actions = [];
    if (preview && canApply) actions.push(checkbox('apply', '采用'));
    if (preview && canGenerate && item.pending && !item.applied) actions.push(checkbox('preview', '生成'));
    if (preview && canGenerate && item.stale && !item.applied) actions.push(checkbox('stale', '重算'));
    if (preview && canRetry) actions.push(checkbox('retry', '重试'));
    const check = actions.join(' ');
    const state = item.applied || item.adopted ? '已采用' : item.pending ? '待生成' : item.stale ? '预览已失效' : item.skipped ? '已跳过' :
      !item.ok ? '失败' : item.writeError ? '写入失败' : item.lastError ? '保留上次预览' : preview ? '可写入' : '已写入';
    const detail = item.writeError || item.lastError || item.error || item.reason || (item.skipped ? '受保护、内容无变化或已被修改' : '');
    const color = item.pending || item.stale || item.skipped || item.lastError ? 'notice' : !item.ok || item.writeError ? 'issue' : 'success';
    return '<tr><td>' + check + '</td><td data-label="客户端">' + esc(AGENT_NAMES[item.agent] || item.agent || 'Codex') + '<div class="mono">' + esc(item.sessionId?.slice(0,12)) + '</div></td>' +
      '<td data-label="原标题">' + esc(item.oldTitle || '(空)') + '</td><td data-label="建议标题">' + esc(item.newTitle || '—') + '</td><td data-label="处理结果" class="' + color + '">' + state + (detail ? '<div class="note">' + esc(detail) + '</div>' : '') + '</td></tr>';
  }).join('') + '</tbody></table>';
  if (!preview) {
    box.scrollTop = scrollTop;
    return;
  }
  const summary = '已跳过 ' + items.filter(item => item.skipped).length + ' 条，失败 ' +
    items.filter(item => !item.skipped && !item.applied && (item.ok === false || item.writeError)).length + ' 条';
  const boxes = [...box.querySelectorAll('.bf-chk')];
  const applyBoxes = boxes.filter(control => control.dataset.kind === 'apply');
  const pendingBoxes = boxes.filter(control => control.dataset.kind === 'preview');
  const missingBoxes = pendingBoxes.filter(control => !items[Number(control.dataset.idx)].adopted);
  const retryBoxes = boxes.filter(control => control.dataset.kind === 'retry');
  const staleBoxes = boxes.filter(control => control.dataset.kind === 'stale');
  const groups = [[get('pickAllPending'), missingBoxes], [get('pickAllApply'), applyBoxes], [get('pickAllRetry'), retryBoxes], [get('pickAllStale'), staleBoxes]];
  const body = box.querySelector('tbody');
  const rows = [...body.rows];
  const rowsByIndex = new Map(rows.map((row, index) => [index, row]));
  const orderKey = ['batchOrder', batchMode, get('bfAgent').value, result.version || 'current'].join('.');
  const savedOrder = readPreference(orderKey, null);
  let pinned = Array.isArray(savedOrder) ? savedOrder : groups.filter(([, controls]) =>
    controls.length && controls.every(control => control.checked)).map(([toggle]) => toggle.id);
  const selectedGroups = pinned.filter(id => groups.some(([toggle, controls]) => toggle.id === id && controls.some(control => control.checked)));
  if (selectedGroups.length !== pinned.length) {
    pinned = selectedGroups;
    savePreference(orderKey, pinned);
  }
  const orderRows = () => {
    const ordered = new Set();
    for (const id of pinned) {
      const group = groups.find(([toggle]) => toggle.id === id);
      if (!group) continue;
      for (const control of group[1]) {
        if (control.checked) ordered.add(rowsByIndex.get(Number(control.dataset.idx)));
      }
    }
    for (const row of rows) ordered.add(row);
    body.replaceChildren(...ordered);
  };
  const count = event => {
    if (event?.target?.matches('.bf-chk')) {
      rememberChoice(items[Number(event.target.dataset.idx)], event.target.checked, event.target.dataset.kind);
      const group = groups.find(([, controls]) => controls.includes(event.target));
      const selectedGroupIds = groups.filter(([, controls]) => controls.some(control => control.checked)).map(([toggle]) => toggle.id);
      pinned = pinned.filter(id => selectedGroupIds.includes(id));
      if (event.target.checked && group) pinned = [group[0].id, ...pinned.filter(id => id !== group[0].id)];
      savePreference(orderKey, pinned);
      orderRows();
      if (event.target.checked) box.scrollTop = 0;
    }
    const selectedApply = applyBoxes.filter(control => control.checked).length;
    const selectedPending = pendingBoxes.filter(control => control.checked).length;
    const selectedRetry = retryBoxes.filter(control => control.checked).length;
    const selectedStale = staleBoxes.filter(control => control.checked).length;
    for (const [toggle, controls] of groups) {
      toggle.indeterminate = controls.some(control => control.checked) && controls.some(control => !control.checked);
      toggle.checked = controls.length > 0 && controls.every(control => control.checked);
    }
    get('previewOutdated').disabled = !selectedPending;
    get('previewOutdated').hidden = !pendingBoxes.length || (result.full && !selectedPending);
    get('generateAll').hidden = !result.full || !items.some(item => !item.applied) || !!result.remaining || !!(selectedPending || selectedRetry || selectedStale || selectedApply) || !!result.stage;
    get('retryOutdated').disabled = !selectedRetry;
    get('staleOutdated').disabled = !selectedStale;
    get('btnApplyBf').disabled = !selectedApply || !previewId;
    get('btnApplyBf').textContent = '采用所选预览 ' + selectedApply + ' 条';
    const applied = items.filter(item => item.applied).length;
    get('batchSummary').textContent = outdated ? [applied && '已采用 ' + applied + ' 条', selectedApply && '已选 ' + selectedApply + ' 条采用',
      selectedPending && '已选 ' + selectedPending + ' 条待生成', selectedRetry && '已选 ' + selectedRetry + ' 条待重试', selectedStale && '已选 ' + selectedStale + ' 条失效预览'].filter(Boolean).join('，') || (result.remaining ? '未完成的生成任务已保存。' : '勾选要采用或重新生成的标题，默认不选中。') :
      '已选 ' + selectedApply + ' / ' + applyBoxes.length + ' 条，' + summary;
  };
  for (const [toggle, controls] of groups) {
    toggle.parentElement.hidden = !controls.length;
    toggle.parentElement.append('（' + controls.length + '）');
    toggle.onchange = () => {
      for (const control of controls) {
        control.checked = toggle.checked;
        rememberChoice(items[Number(control.dataset.idx)], control.checked, control.dataset.kind, false);
      }
      savePreference('selected', [...selectedChoices].slice(-4000));
      pinned = pinned.filter(id => id !== toggle.id);
      if (toggle.checked) pinned.unshift(toggle.id);
      savePreference(orderKey, pinned);
      orderRows();
      box.scrollTop = 0;
      count();
    };
  }
  boxes.forEach(control => control.onchange = count);
  if (pinned.length) orderRows();
  box.scrollTop = scrollTop;
  count();
}

async function previewBackfill() {
  const mode = batchMode;
  if (usesModel()) return outdatedBatch();
  if (needsSettingsSave()) return;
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
        limit: 0,
        dryRun: true,
      },
    });
    if (pendingPreview === request) {
      renderBatch(res, true);
      batchViewReady = true;
    }
  } catch (e) {
    if (pendingPreview === request) box.innerHTML = '<div class="empty">预览失败：' + esc(e.message) + '</div>';
  } finally {
    if (pendingPreview === request) {
      pendingPreview = null;
      batchViewReady = true;
      batchBusy(false);
    }
  }
}

function showBatchResult(result) {
  const counts = row => '写入 ' + row.succeeded + ' 条，跳过 ' + row.skipped + ' 条，失败 ' + row.failed + ' 条';
  const clients = Object.entries(result.byAgent || {});
  const lines = clients.length === 1 ? [] : ['本次共' + counts(result)];
  for (const [agent, row] of clients) lines.push((AGENT_NAMES[agent] || agent) + ' · ' + counts(row));
  if (result.byAgent?.codex?.succeeded) {
    lines.push('Codex 已保存到本机。若桌面侧栏仍显示旧标题，请切换会话或刷新客户端。');
  }
  const remaining = result.remainingPreview?.items || outdatedScan?.items || [];
  if (remaining.some(item => !item.applied && !item.skipped && item.newTitle)) {
    lines.push('其余预览已保留。');
  }
  get('batchSummary').textContent = lines.join('\\n');
  if (result.snapshotId) addSnapshot(result);
  loadLogs();
  loadSessions();
}

async function applyBackfill() {
  if (pendingPreview) return toast('上一批仍在处理中，请稍后再试。');
  if (needsSettingsSave()) return;
  const indices = selectedBatchIndices('apply');
  if (!indices.length || !previewId) return;
  const selection = { previewId, indices };
  const outdated = usesModel();
  if (!confirmAction('确认采用已勾选的 ' + indices.length + ' 条标题？不调用模型，写入前会保存快照。')) return;
  const request = { action: 'apply' };
  pendingPreview = request;
  batchBusy(true);
  get('btnApplyBf').textContent = '正在写入…';
  if (outdated) {
    showProgress(request, { stage:'write', done:0, total:indices.length });
    request.timer = setInterval(async () => {
      if (request.polling) return;
      request.polling = true;
      try {
        const progress = await api('/api/outdated', { method:'POST', body:{ action:'progress', scanId:selection.previewId, summaryOnly:true } });
        if (pendingPreview === request && progress.stage) showProgress(request, progress);
      } catch {} finally { request.polling = false; }
    }, 1200);
  }
  try {
    const result = await api('/api/apply-preview', { method: 'POST', body: selection });
    if (outdated) {
      result.items.forEach((item, index) => {
        const previous = outdatedScan.items[indices[index]];
        if (item.skipped) Object.assign(previous, { skipped: true, error: item.error, writeError: undefined });
        else if (item.ok) Object.assign(previous, { applied: true, writeError: undefined });
        else previous.writeError = item.error || '写入失败，已保留预览';
        if (item.ok && !item.skipped) rememberChoice(previous, false, 'apply', false);
      });
      savePreference('selected', [...selectedChoices].slice(-4000));
      showOutdatedScan(outdatedScan);
    } else {
      result.items?.forEach((item, index) => {
        if (item.ok && !item.skipped) rememberChoice(activePreviewItems[indices[index]], false);
      });
      if (result.remainingPreview?.previewId) renderBatch(result.remainingPreview, true);
      else renderBatch(result, false);
    }
    showBatchResult(result);
  } catch (error) {
    get('batchSummary').textContent = '写入未完成，预览和选择仍保留。' + error.message;
  } finally {
    clearInterval(request.timer);
    if (pendingPreview === request) pendingPreview = null;
    get('btnApplyBf').textContent = '采用所选预览 ' + document.querySelectorAll('.bf-chk[data-kind="apply"]:checked').length + ' 条';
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
  const timestamp = Number(snapshotPath.match(/titles-snapshot-([0-9]+)/)?.[1]);
  info.title = snapshotPath;
  info.textContent = (timestamp ? new Date(timestamp).toLocaleString('zh-CN') + ' · ' : '') + '写入前快照';
  const button = document.createElement('button');
  button.textContent = '撤销这次写入';
  button.onclick = async () => {
    if (!confirmAction('还原这次写入前的标题？已锁定或另有修改的会话可能被跳过。')) return;
    button.disabled = true;
    try {
      const result = await api('/api/restore', { method:'POST', body:{ snapshotId } });
      const reasons = [...new Set((result.skippedItems || []).map(item => item.reason))];
      info.textContent = '已还原 ' + result.restored + ' 条，跳过 ' + result.skipped + ' 条，失败 ' + result.failed + ' 条。' + (reasons.length ? reasons.join('。') + '。' : '');
      if (result.failed) button.disabled = false;
      else button.remove();
      if (result.restored && !get('btnPreviewBf').disabled) previewBackfill();
      loadSessions();
      loadLogs();
    } catch (error) { button.disabled = false; toast('还原失败，' + error.message); }
  };
  row.append(info, button);
  get('snapshots').prepend(row);
}

async function loadLogs() {
  const box = document.getElementById('logsContainer');
  if (!box.closest('details').open) return;
  try {
    const data = await api('/api/logs?limit=60');
    if (!data.logs.length) { box.textContent = '(暂无事件日志)'; return; }
    box.textContent = data.logs.map(entry => {
      const model = entry.primaryError && !entry.error ? entry.primaryError + ' → ' + entry.model : entry.model;
      return ['[' + fmtTime(entry.ts) + ']', '[' + (entry.displayAgent || entry.agent || '-') + ']',
        entry.event || entry.action, '→', entry.displayTitle || entry.title, model && '[' + model + ']', entry.error,
        entry.latencyMs && '(' + entry.latencyMs + 'ms)'].filter(Boolean).join(' ');
    }).join('\\n');
  } catch (e) { box.textContent = '加载日志失败：' + e.message; }
}

function updateGlobalBadge(cfg) {
  const b = document.getElementById('globalBadge');
  b.innerHTML = cfg.enabled
    ? '<span class="dot ok"></span><span>全局开关已开启</span>'
    : '<span class="dot warn"></span><span>已全局暂停</span>';
}

async function shutdownPanel() {
  if (!confirmAction('退出后各客户端的钩子仍可运行。如果没有运行 MCP 服务，Codex 和 Claude Code 的阶段更新与 Codex 自动校正将暂停。确定退出？')) return;
  try { await api('/api/shutdown', { method: 'POST' }); } catch (error) { return toast(error.message); }
  clearInterval(sessionRefreshTimer);
  clearInterval(setupTimer);
  clearInterval(pendingPreview?.timer);
  pendingPreview = null;
  requestVersion++;
  document.body.innerHTML = '<div style="padding:60px;text-align:center;color:#93a0b8">管理面板已退出，可关闭此标签页。</div>';
}

const pageVersion = ${JSON.stringify(pageVersion)};
const { refreshUpdateStatus } = (${mountUpdates})({api, toast, hasUnsavedSettings, pageVersion});
let versionCheck = 0;
async function checkVersion() {
  const status = get('versionStatus');
  if (!status) return;
  const check = ++versionCheck;
  let message = '无法核实本地版本';
  let hint = '请确认面板可用并重新检查。';
  let detail = '';
  try {
    const response = await fetch('/api/version', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4000) });
    const { running, disk, commit } = response.ok ? (await response.json() ?? {}) : {};
    const valid = build => typeof build?.version === 'string' && build.version && typeof build.fingerprint === 'string' && build.fingerprint;
    const same = (left, right) => left.version === right.version && left.fingerprint === right.fingerprint;
    const label = build => 'v' + build.version + ' · ' + build.fingerprint;
    if (valid(running) && valid(disk)) {
      detail = ['管理台 ' + label(running), '本机文件 ' + label(disk), commit && '启动时提交 ' + commit].filter(Boolean).join('\\n');
      if (!same(running, disk)) {
        message = '需重启面板';
        hint = '请退出面板后重新打开。';
      } else if (valid(pageVersion)) {
        const matches = same(pageVersion, running);
        message = matches ? '本机版本一致' : '页面可刷新';
        hint = matches ? '仅表示页面、管理台与本机文件一致。点击检查更新可查询 GitHub 正式版。' : '请用浏览器重新加载本页。';
      }
    }
  } catch (error) {
    if (error.name === 'TypeError') {
      message = '连接已断开';
      hint = '请确认本地面板正在运行。';
    }
  }
  const info = get('buildInfo');
  if (check !== versionCheck || !info) return;
  status.textContent = message;
  status.title = hint;
  info.textContent = detail || hint;
  status.classList.toggle('notice', message !== '本机版本一致');
}

async function refreshAll() {
  checkVersion();
  loadHooks();
  const active = document.querySelector('.panel.active')?.id.slice(4);
  if (active === 'hooks') return refreshUpdateStatus();
  if (active === 'config') return loadConfigUI();
  if (active === 'backfill') return openBatch();
  loadSessions();
}

function refreshCodexSetup() {
  const step = get('codexSetup')?.dataset.step;
  if ((step === 'review' || step === 'test') && !get('codexRecheck').disabled) loadHooks();
}
// Check file metadata while onboarding. Only start app-server when something changes.
let checkingSetup = false;
async function watchCodexSetup() {
  const panel = get('codexSetup');
  if (checkingSetup || document.hidden || !panel || panel.hidden || changingHooks || get('codexRecheck').disabled ||
      get('codexOpen').disabled || !['review', 'test'].includes(panel.dataset.step)) return;
  checkingSetup = true;
  const revision = hookRevision;
  try {
    const state = await api('/api/codex/setup-state', { signal: AbortSignal.timeout(3500) });
    if (revision !== hookRevision || panel.hidden) return;
    const waitingForWrite = panel.dataset.step === 'test' && state.writeRevision !== panel.dataset.writeRevision;
    if (waitingForWrite || state.setupRevision !== panel.dataset.revision || String(state.cliRunning) !== panel.dataset.cliRunning) {
      await loadHooks(true);
    }
  } catch { /* A focus change or manual refresh retries after a disconnected console. */ }
  finally { checkingSetup = false; }
}
const setupTimer = setInterval(watchCodexSetup, 3500);
window.addEventListener('focus', refreshCodexSetup);
window.addEventListener('pageshow', event => { if (event.persisted) checkVersion(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  checkVersion();
  refreshCodexSetup();
  refreshSessionsIfIdle();
});
const sessionRefreshTimer = setInterval(refreshSessionsIfIdle, 20000);
refreshAll();
refreshUpdateStatus(true);
const translate = (${mountWebI18n})();
</script>
</body>
</html>`;

export async function startWebUi({ port, openBrowser = true, idleCheckIntervalMs = 60 * 1000, restartId, updateRequest } = {}) {
  ensureDataDirs();
  const cfg = loadConfig();
  const host = cfg.ui?.host || '127.0.0.1';
  const desiredPort = Number(port || cfg.ui?.port || 38425);

  // Reuse already-running Web UI instance instead of spawning a duplicate server on a random port
  const existing = restartId ? null : await findRunningUi();
  if (existing && (!port || Number(existing.port) === desiredPort)) {
    if (openBrowser) openBrowserUrl(existing.url);
    return { url: existing.url, port: existing.port, server: null, alreadyRunning: true };
  }

  const running = readLocalVersion() ?? { version: PACKAGE_VERSION, fingerprint: null };
  const commit = readCommit();
  const html = renderPage(running);
  let lastActivity = Date.now();
  let server;
  const previews = new Map();
  const singleCandidates = new Map();
  const applyingPreviews = new Set();
  const undoFile = path.join(RUNTIME_DIR, 'web-title-undo.json');
  const snapshots = new Map();
  if (fs.existsSync(undoFile)) {
    const entries = JSON.parse(fs.readFileSync(undoFile, 'utf8'));
    for (const [id, name] of entries.slice(-16)) {
      if (!/^titles-snapshot-\d+-[a-f0-9-]+\.json$/u.test(name)) continue;
      const file = path.join(BACKUPS_DIR, name);
      if (fs.existsSync(file)) snapshots.set(id, file);
    }
  }
  function saveUndo() {
    atomicWriteJson(undoFile, [...snapshots].map(([id, file]) => [id, path.basename(file)]));
  }
  const scans = new Map();
  const legacyDrafts = openTitlePreviews();
  const fullDrafts = openTitlePreviews(true);
  const draftsFor = scan => scan.full ? fullDrafts : legacyDrafts;
  let updating;
  let openingCli = false;
  let cliPid;
  const localConsole = ['127.0.0.1', 'localhost'].includes(host);
  let writes = 0;
  let closing = false;
  const busy = () => closing || writes > 0 || Boolean(updating) || applyingPreviews.size > 0 || openingCli;
  const updates = createUpdateManager({ running, commit, busy, request: updateRequest,
    async restart(target, id) {
      if (!closing) {
        closing = true;
        const closed = new Promise(resolve => server.close(resolve));
        const drain = setTimeout(() => server.closeAllConnections(), 3000);
        try { await Promise.all([closed, stopBackground()]); }
        finally { clearTimeout(drain); }
      }
      await restartConsole(url, target, id);
    },
    finish: () => process.exit(0),
  });

  function setupState() {
    const revision = files => files.map(file => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0).join('/');
    const setupRevision = revision([path.join(CODEX_DIR, 'hooks.json'), path.join(CODEX_DIR, 'config.toml')]);
    const writeRevision = revision([STATE_DB_PATH, STATE_DB_PATH + '-wal']);
    let cliRunning;
    if (cliPid) {
      try { process.kill(cliPid, 0); cliRunning = true; }
      catch { cliRunning = false; }
    }
    return { setupRevision, writeRevision, cliRunning };
  }

  async function diagnostics(scope, verifiedCodex) {
    const setup = setupState();
    const [hooks, agy, syncHealth] = await Promise.all([
      verifiedCodex ? { ...(scope === 'all' ? getHooksStatus('all') : {}), codex: verifiedCodex } : getVerifiedHooksStatus(scope),
      scope === 'all' ? pingAgy() : undefined,
      getSyncHealth({ includePending: scope === 'all' }),
    ]);
    const launch = localConsole ? await codexCliCommand(hooks.codex).catch(() => null) : null;
    return { config: publicConfig(loadConfig()), hooks, agy, syncHealth, ...setup,
      canOpenCodexCli: localConsole && canOpenCodexCli(hooks.codex), codexCommand: launch?.command };
  }

  function withSnapshot(result) {
    if (!result.snapshotPath) return result;
    const snapshotId = remember(snapshots, result.snapshotPath);
    saveUndo();
    return { ...result, snapshotId };
  }

  function publishScan(scan) {
    const items = scan.items;
    const scanId = items.length ? remember(scans, scan) : null;
    const previewId = items.some(writable) ? remember(previews, scan) : null;
    const undo = [...snapshots].map(([snapshotId, snapshotPath]) => ({ snapshotId, snapshotPath }));
    const remaining = scan.version === 'current' ? items.filter(item => draftsFor(scan).queued(scan.agent, item)).length : 0;
    return { ...scan, total: items.length, remaining, scanId, previewId, snapshots: undo };
  }

  async function outdatedRequest(body, res) {
    const { action, agent = 'all', scanId, version = 'current' } = body;
    const full = body.full === true;
    if (action === 'progress') {
      const progress = updating?.scanId === scanId && updating?.progress;
      if (!progress) return sendJson(res, 200, {});
      const { stage, done, total } = progress;
      return sendJson(res, 200, body.summaryOnly ? { stage, done, total } : progress);
    }
    if (action === 'pause') {
      if (!updating || updating.scanId !== scanId || updating.progress.stage !== 'llm' || updating.direct) {
        return sendJson(res, 409, { error: '当前没有可暂停的生成任务' });
      }
      updating.progress.pausing = true;
      return sendJson(res, 200, { ok: true });
    }
    if (updating) {
      if (!action && updating.agent === agent && Boolean(updating.progress.full) === full) {
        return sendJson(res, 200, { ...updating.progress, scanId: updating.scanId, busy: true });
      }
      return sendJson(res, 409, { error: '另一批标题仍在处理中，请稍后再试' });
    }
    if (action === undefined) {
      if (agent !== 'all' && !Object.hasOwn(AGENT_LABELS, agent)) return sendJson(res, 400, { error: '无效的客户端' });
      const scan = await scanOutdatedTitles({ agent, full });
      const view = draftsFor(scan).view(scan.items, version);
      return sendJson(res, 200, publishScan({ ...scan, ...view, agent }));
    }
    if (!['preview', 'apply', 'regenerate', 'retry', 'stale', 'resume'].includes(action)) return sendJson(res, 400, { error: '无效的更新操作' });
    const scan = scans.get(scanId);
    if (!scan) return sendJson(res, 409, { error: '名单已失效，请重新扫描以恢复已保存的预览' });
    const drafts = draftsFor(scan);
    if (scan.full && action === 'apply') return sendJson(res, 409, { error: '请先生成预览，再勾选确认写入' });
    if (scan.version !== 'current') return sendJson(res, 409, { error: '历史预览不可重新生成，请先切换到当前预览' });
    if (!drafts.unchanged(scan.items.filter(item => !item.applied))) return sendJson(res, 409, { error: '其他页面已更新预览，请刷新名单' });
    const direct = action === 'apply' && scan.items.every(item => item.pending);
    if (action === 'apply' && !direct) return sendJson(res, 409, { error: '已有预览，请勾选确认后写入' });
    const eligible = {
      resume: item => !item.applied && drafts.queued(scan.agent, item),
      preview: item => item.pending && !item.applied,
      retry: item => (item.ok === false || item.lastError) && !item.skipped && !item.applied,
      stale: item => item.stale && !item.applied,
    }[action];
    let indices = body.indices;
    if (eligible) {
      if (indices === undefined) indices = scan.items.flatMap((item, index) => eligible(item) ? [index] : []);
      if (!Array.isArray(indices) || !indices.length || indices.some(index => !Number.isInteger(index) || index < 0 || index >= scan.items.length ||
          !eligible(scan.items[index])) ||
          new Set(indices).size !== indices.length) {
        return sendJson(res, 400, { error: '请选择尚未生成、失败或失效的标题后重试' });
      }
    }
    const requested = eligible ? new Set(indices) : null;
    const generate = scan.items.filter((item, index) => !item.applied && (requested ? requested.has(index) : direct || action === 'regenerate'));
    const working = scan.items.slice();
    const position = new Map(working.map((item, index) => [previewKey(item), index]));
    const progress = { ...scan, items: working, stage: 'llm', done: 0, total: generate.length };
    scans.delete(scanId);
    updating = { scanId, agent: scan.agent, progress, direct };
    try {
      if (generate.length) {
        drafts.start(scan.agent, generate);
        await backfillSessions({ agent: scan.agent, limit: 0, full: scan.full, outdatedOnly: !scan.full, scannedItems: generate,
          shouldPause: () => progress.pausing, dryRun: true, retryOnFailure: scan.full, onItem(item) {
            const index = position.get(previewKey(item));
            working[index] = drafts.save(scan.items[index], item);
            drafts.finish(scan.agent, scan.items[index]);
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
    const automatic = pathname === '/api/codex/setup-state' || pathname === '/api/update/status' ||
      (['/api/sessions', '/api/status'].includes(pathname) && u.searchParams.get('auto') === 'true');
    if (!automatic) lastActivity = Date.now();

    let writing = false;
    try {
      if (pathname.startsWith('/api/update/')) {
        if (!localConsole || req.headers.host !== new URL(url).host || (req.headers.origin && req.headers.origin !== url) ||
            (req.method === 'POST' && (req.headers.origin !== url || req.headers['content-type'] !== 'application/json'))) {
          return sendJson(res, 403, { error: '请从本机管理台操作更新。' });
        }
        if (req.method === 'GET' && pathname === '/api/update/health') {
          return sendJson(res, 200, { pid: process.pid, operation: restartId, version: running.version, commit,
            backgroundReady: serviceHealth(running).backgroundReady });
        }
        if (req.method === 'GET' && pathname === '/api/update/status') return sendJson(res, 200, await updates.status());
        if (req.method === 'POST' && pathname === '/api/update/check') {
          const body = await readJsonBody(req);
          if (typeof body.automatic !== 'boolean') return sendJson(res, 400, { error: '缺少检查方式。' });
          return sendJson(res, 200, await updates.check(body.automatic));
        }
        if (req.method === 'POST' && ['/api/update/install', '/api/update/rollback'].includes(pathname)) {
          const body = await readJsonBody(req);
          try { return sendJson(res, 202, await updates.start(pathname.split('/').pop(), body)); }
          catch (error) { return sendJson(res, 409, { error: error.message }); }
        }
        return sendJson(res, 404, { error: 'Not Found' });
      }
      if (req.method === 'POST') {
        if (closing || updates.active()) return sendJson(res, 409, { error: '管理台正在切换版本，请稍后再试。' });
        writing = true;
        writes++;
      }
      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/version') {
        return sendJson(res, 200, { running, disk: readLocalVersion(), commit });
      }
      if (req.method === 'POST' && pathname === '/api/version/release') {
        if (req.headers['content-type'] !== 'application/json' || (req.headers.origin && req.headers.origin !== url)) {
          return sendJson(res, 403, { error: '请从本机管理台检查更新' });
        }
        try {
          return sendJson(res, 200, await checkRelease(running.version));
        } catch (error) {
          const reason = error.name === 'TimeoutError' ? '连接 GitHub 超时' : error instanceof TypeError ? '无法连接 GitHub' : error.message;
          return sendJson(res, 502, { error: reason });
        }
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
        singleCandidates.clear();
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
      if (req.method === 'GET' && pathname === '/api/codex/setup-state') return sendJson(res, 200, setupState());
      if (req.method === 'GET' && pathname === '/api/status') {
        const scope = u.searchParams.get('scope') === 'codex' ? 'codex' : 'all';
        return sendJson(res, 200, await diagnostics(scope));
      }
      if (req.method === 'POST' && pathname === '/api/codex/open-cli') {
        if (!localConsole || req.headers.origin !== url || req.headers.host !== new URL(url).host ||
            req.headers['content-type'] !== 'application/json') {
          return sendJson(res, 403, { error: '请从本机管理台打开 Codex CLI' });
        }
        if (openingCli) return sendJson(res, 409, { error: '正在启动 Codex CLI' });
        openingCli = true;
        try {
          const { codex } = await getVerifiedHooksStatus('codex');
          if (!canOpenCodexCli(codex)) return sendJson(res, 409, { error: '当前钩子状态已变化，请重新检查' });
          if (cliPid) {
            try {
              process.kill(cliPid, 0);
              return sendJson(res, 200, { ok: true, alreadyRunning: true });
            } catch { cliPid = undefined; }
          }
          const launched = await openCodexCli(codex);
          cliPid = launched.pid;
          return sendJson(res, 200, { ok: true });
        } finally { openingCli = false; }
      }
      if (req.method === 'POST' && pathname === '/api/hooks') {
        const body = await readJsonBody(req);
        const result =
          body.action === 'uninstall'
            ? uninstallHooks(body.agent || 'all')
            : await installAndVerifyHooks(body.agent || 'all');
        const values = Object.values(result);
        const ok = values.length > 0 && values.every(item => item.ok && !item.skipped);
        const scope = body.agent === 'codex' && body.scope === 'codex' ? 'codex' : 'all';
        const status = await diagnostics(scope, result.codex?.hookStatus);
        return sendJson(res, 200, { ok, result, diagnostics: status });
      }
      if (req.method === 'GET' && pathname === '/api/models') {
        try {
          return sendJson(res, 200, { models: await listProviderModels(loadConfig()) });
        } catch (error) {
          return sendJson(res, 502, { error: error.message });
        }
      }
      if (req.method === 'POST' && pathname === '/api/test-llm') {
        const { baseUrl, model } = await readJsonBody(req);
        const config = loadConfig();
        if (baseUrl !== undefined && baseUrl !== config.llm.baseUrl) {
          return sendJson(res, 400, { error: '接口地址已更改，请先保存再测试' });
        }
        if (typeof model === 'string' && model.trim()) config.llm.model = model.trim();
        const result = await testLlmConnection(config);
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
        const guard = b.currentTitle === undefined ? undefined : { expectedTitle: b.currentTitle, eventId: b.eventId, source: b.title ? 'manual' : 'status' };
        const r = await renameSession(b.agent, b.sessionId, b.title, { status: b.status, lock: b.lock, expectedTitle: b.expectedTitle, variant: b.variant, guard });
        return sendJson(res, 200, r);
      }
      if (req.method === 'POST' && pathname === '/api/sessions/lock') {
        const b = await readJsonBody(req);
        const r = await lockSession(b.agent, b.sessionId, b.locked, Boolean(b.fullyLocked), b.variant, b);
        return sendJson(res, 200, r);
      }
      if (req.method === 'POST' && pathname === '/api/sessions/regenerate') {
        const { agent, sessionId, variant } = await readJsonBody(req);
        const candidate = await regenerateSingleSession(agent, sessionId, { apply: false, variant });
        if (!candidate.ok) return sendJson(res, 200, candidate);
        return sendJson(res, 200, { ok: true, candidateId: remember(singleCandidates, candidate),
          oldTitle: candidate.oldTitle, newTitle: candidate.newTitle });
      }
      if (req.method === 'POST' && pathname === '/api/sessions/adopt') {
        const { candidateId } = await readJsonBody(req);
        const candidate = singleCandidates.get(candidateId);
        if (!candidate) return sendJson(res, 409, { error: '候选已失效，请重新生成' });
        singleCandidates.delete(candidateId);
        return sendJson(res, 200, await applyRegeneratedTitle(candidate));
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
        else if (pathname === '/api/restyle') result = await restyleSessions({ agent, limit: b.limit === 0 ? 0 : limit });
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
        if (!Array.isArray(indices) || !indices.length || indices.some(index => !Number.isInteger(index) || index < 0 || index >= items.length ||
          !writable(items[index]))) {
          return sendJson(res, 400, { error: '选中项无效，请重新预览。' });
        }
        const selectedIndices = [...new Set(indices)];
        const selected = selectedIndices.map(index => items[index]);
        if (outdated && stored.version === 'current' && !draftsFor(stored).unchanged(selected)) return sendJson(res, 409, { error: '预览已更新，请刷新名单' });
        if (applyingPreviews.has(previewId)) return sendJson(res, 409, { error: '这批预览正在写入，请稍后刷新结果' });
        if (outdated && updating) return sendJson(res, 409, { error: '另一批标题仍在处理中，请稍后再试' });
        applyingPreviews.add(previewId);
        if (outdated) updating = { scanId: previewId, agent: stored.agent, progress: { ...stored, stage: 'write', done: 0, total: selected.length } };
        try {
          const result = await applyBackfillPreview(selected, outdated ? update => Object.assign(updating.progress, update) : undefined);
          if (outdated) {
            for (const [index, item] of result.items.entries()) {
              if (item.ok && !item.skipped) {
                Object.assign(selected[index], { applied: true, writeError: undefined });
                if (stored.full) fullDrafts.markApplied(item);
              }
              else if (item.skipped) Object.assign(selected[index], { skipped: true, error: item.error, writeError: undefined });
              else selected[index].writeError = item.error || '写入失败';
            }
            if (stored.full) fullDrafts.flush();
            if (!items.some(writable)) previews.delete(previewId);
          } else {
            const succeeded = new Set(result.items.flatMap((item, index) => item.ok && !item.skipped ? [selectedIndices[index]] : []));
            for (const [index, item] of result.items.entries()) {
              if (succeeded.has(selectedIndices[index])) items[selectedIndices[index]] = { ...items[selectedIndices[index]], applied: true };
              else if (item.skipped) items[selectedIndices[index]] = { ...item, writeError: undefined };
              else items[selectedIndices[index]] = { ...items[selectedIndices[index]], writeError: item.error || '写入失败，预览已保留' };
            }
            const remaining = items.filter((item, index) => !succeeded.has(index));
            previews.delete(previewId);
            if (remaining.length) {
              const remainingPreviewId = remember(previews, remaining);
              result.remainingPreview = { items: remaining, previewId: remainingPreviewId };
            }
          }
          return sendJson(res, 200, withSnapshot(result));
        } finally {
          if (outdated) updating = null;
          applyingPreviews.delete(previewId);
        }
      }
      if (req.method === 'POST' && pathname === '/api/restore') {
        const { snapshotId } = await readJsonBody(req);
        const snapshotPath = snapshots.get(snapshotId);
        if (!snapshotPath) return sendJson(res, 409, { error: '找不到本次写入的快照。请核对保存的快照后通过命令行还原。' });
        snapshots.delete(snapshotId);
        try {
          const result = await restoreSnapshot(snapshotPath);
          if (result.failed) snapshots.set(snapshotId, snapshotPath);
          saveUndo();
          return sendJson(res, 200, result);
        } catch (error) {
          snapshots.set(snapshotId, snapshotPath);
          throw error;
        }
      }
      if (req.method === 'GET' && pathname === '/api/logs') {
        const limit = Number(u.searchParams.get('limit') || 60);
        return sendJson(res, 200, { logs: enrichEventLogs(readEventLogs(limit), BACKUPS_DIR) });
      }
      if (req.method === 'POST' && pathname === '/api/shutdown') {
        if (updating || applyingPreviews.size || writes > 1) return sendJson(res, 409, { error: '还有操作在处理中，请完成后再退出。' });
        closing = true;
        sendJson(res, 200, { ok: true });
        setTimeout(shutdown, 150);
        return;
      }
      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      sendJson(res, 500, { error: String(err?.message || err) });
    } finally {
      if (writing) writes--;
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (!restartId && err.code === 'EADDRINUSE') {
        server.listen(0, host, resolve);
      } else {
        reject(err);
      }
    });
    server.listen(desiredPort, host, resolve);
  });

  const addr = server.address();
  const stopReconciliation = startReloadableReconciliation();
  let stopping;
  const stopBackground = () => stopping ??= stopReconciliation();
  function shutdown() {
    if (stopping || (updates.active() && !restartId)) return;
    closing = true;
    setTimeout(() => process.exit(0), 12000).unref();
    const closed = new Promise(resolve => server.close(resolve));
    void Promise.allSettled([stopBackground(), closed]).then(() => process.exit(0));
  }
  const actualPort = typeof addr === 'object' && addr ? addr.port : desiredPort;
  const url = `http://${host}:${actualPort}`;
  atomicWriteJson(UI_INFO_PATH, { url, port: actualPort, pid: process.pid, startedAt: new Date().toISOString() });

  const idleTimer = setInterval(() => {
    const idleMinutes = loadConfig().ui?.idleShutdownMinutes ?? 45;
    if (idleMinutes > 0 && !busy() && Date.now() - lastActivity > idleMinutes * 60 * 1000) shutdown();
  }, idleCheckIntervalMs);
  idleTimer.unref();

  server.once('close', () => {
    clearInterval(idleTimer);
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    cleanupInfo();
    void stopBackground();
  });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (openBrowser) openBrowserUrl(url);
  return { url, port: actualPort, server };
}
