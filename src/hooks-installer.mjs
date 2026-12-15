import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import {
  PROJECT_ROOT,
  SUPPORTED_AGENTS,
  AGENT_LABELS,
  backupFileOnce,
  atomicWriteJson,
} from './config.mjs';
import { ensureRunnerShim } from './engine.mjs';
import { PACKAGE_VERSION } from './version.mjs';

const MARKER = 'agent-title-sync';
const DSH_PLUGIN_NAME = 'dsh-agent-title-sync';
const DSH_PLUGIN_SRC = path.join(PROJECT_ROOT, 'dsh-plugin');
const OPENCODE_PLUGIN_SRC = path.join(PROJECT_ROOT, 'opencode-plugin', 'index.mjs');

function resolveHome(opts) {
  return opts?.homeDir ? path.resolve(opts.homeDir) : os.homedir();
}

function codexDirectory(opts) {
  if (!opts?.homeDir && process.env.CODEX_HOME) return path.resolve(process.env.CODEX_HOME);
  return path.join(resolveHome(opts), '.codex');
}

function nodeCmd(agent, event, opts = {}) {
  const shim = (opts.runnerShim || ensureRunnerShim()).replace(/\\/g, '/');
  const nodeExe = process.execPath.replace(/\\/g, '/');
  if (agent === 'codex' && process.platform === 'win32') {
    const quote = value => `'${value.replaceAll("'", "''")}'`;
    return `& ${quote(nodeExe)} --no-warnings ${quote(shim)} hook ${agent} ${event}`;
  }
  return `"${nodeExe}" --no-warnings "${shim}" hook ${agent} ${event}`;
}

function isOurHookEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof entry.command === 'string' && entry.command.includes(MARKER)) return true;
  if (typeof entry.name === 'string' && entry.name.includes(MARKER)) return true;
  if (Array.isArray(entry.hooks)) {
    return entry.hooks.some(
      (h) =>
        (typeof h?.command === 'string' && h.command.includes(MARKER)) ||
        (typeof h?.name === 'string' && h.name.includes(MARKER)),
    );
  }
  return false;
}

function readJsonSafe(fp) {
  if (!fs.existsSync(fp)) return null;
  return JSON.parse(fs.readFileSync(fp, 'utf8'));
}

// ---------- Claude-style hooks (Claude Code, Codex, WorkBuddy, Gemini CLI) ----------

function inspectClaudeStyleHooks(settingsPath, events, inspectCommands) {
  if (!fs.existsSync(settingsPath)) {
    return { status: 'unavailable', path: settingsPath, detail: '配置文件不存在' };
  }
  try {
    const data = readJsonSafe(settingsPath);
    const hooks = data?.hooks || {};
    const belongs = inspectCommands ? group => Array.isArray(group?.hooks) && group.hooks.some(isCodexHook) : isOurHookEntry;
    const present = events.filter((ev) => Array.isArray(hooks[ev]) && hooks[ev].some(belongs));
    const status = present.length === events.length ? 'installed' : present.length > 0 ? 'partial' : 'not_installed';
    const info = { status, path: settingsPath, events: present, expectedEvents: events };
    if (inspectCommands) {
      const commands = present.flatMap(event => hooks[event].flatMap(group => group?.hooks || [])).filter(isCodexHook);
      const detail = inspectCommands(commands);
      if (detail) return { ...info, status: 'error', detail, needsRepair: true };
    }
    return info;
  } catch (err) {
    return { status: 'error', path: settingsPath, detail: err.message };
  }
}

function installClaudeStyleHooks(agent, settingsPath, events, backupTag, opts = {}) {
  if (!fs.existsSync(settingsPath)) {
    return { ok: false, skipped: true, path: settingsPath, detail: '未检测到该客户端配置文件' };
  }
  if (!opts.skipBackup) backupFileOnce(settingsPath, backupTag);
  const data = readJsonSafe(settingsPath);
  const original = agent === 'codex' ? JSON.stringify(data) : null;
  if (!data.hooks || typeof data.hooks !== 'object') data.hooks = {};

  for (const ev of events) {
    const existing = Array.isArray(data.hooks[ev]) ? data.hooks[ev] : [];
    if (agent === 'codex') {
      data.hooks[ev] = updateCodexGroups(existing, ev, opts);
      continue;
    }
    const cleaned = existing.filter((item) => !isOurHookEntry(item));
    const entry =
      agent === 'gemini'
        ? {
            matcher: '',
            hooks: [
              {
                name: `${MARKER}-${ev.toLowerCase()}`,
                type: 'command',
                command: nodeCmd(agent, ev, opts),
                timeout: 8000,
              },
            ],
          }
        : {
            hooks: [
              {
                type: 'command',
                command: nodeCmd(agent, ev, opts),
                timeout: 8,
              },
            ],
          };
    cleaned.push(entry);
    data.hooks[ev] = cleaned;
  }

  if (!original || original !== JSON.stringify(data)) atomicWriteJson(settingsPath, data);
  return { ok: true, path: settingsPath, events };
}

function uninstallClaudeStyleHooks(settingsPath, events) {
  if (!fs.existsSync(settingsPath)) return { ok: true, path: settingsPath, removed: 0 };
  const data = readJsonSafe(settingsPath);
  if (!data?.hooks || typeof data.hooks !== 'object') return { ok: true, path: settingsPath, removed: 0 };
  let removed = 0;
  for (const ev of events) {
    if (!Array.isArray(data.hooks[ev])) continue;
    if (events === CODEX_EVENTS) {
      data.hooks[ev] = updateCodexGroups(data.hooks[ev], ev, null, () => removed++);
    } else {
      const before = data.hooks[ev].length;
      data.hooks[ev] = data.hooks[ev].filter((item) => !isOurHookEntry(item));
      removed += before - data.hooks[ev].length;
    }
    if (data.hooks[ev].length === 0) delete data.hooks[ev];
  }
  if (Object.keys(data.hooks).length === 0) delete data.hooks;
  atomicWriteJson(settingsPath, data);
  return { ok: true, path: settingsPath, removed };
}

// ---------- Codex hooks (~/.codex/hooks.json) ----------

const CODEX_EVENTS = ['UserPromptSubmit', 'PermissionRequest', 'Stop', 'Interrupt'];

function isCodexHook(hook) {
  const command = hook?.commandWindows || hook?.command;
  return typeof command === 'string' && /[\\/]\.agent-title-sync[\\/]run\.mjs["']?\s+hook\s+codex\s+\w+\s*$/i.test(command);
}

function updateCodexGroups(groups, event, opts, onRemove) {
  const entry = opts && { type: 'command', command: nodeCmd('codex', event, opts), timeout: event === 'Interrupt' ? 3 : 8,
    statusMessage: `Agent Title Sync · ${event}` };
  let installed = false;
  const updated = groups.flatMap(group => {
    if (!Array.isArray(group?.hooks) || !group.hooks.some(isCodexHook)) return [group];
    const hooks = group.hooks.flatMap(hook => {
      if (!isCodexHook(hook)) return [hook];
      if (!entry || installed) {
        onRemove?.();
        return [];
      }
      installed = true;
      // A label is part of Codex's trust hash. Preserve it on unchanged installations.
      if (hook.command === entry.command && !hook.commandWindows && !opts.labelUntrusted?.includes(event)) {
        return [{ ...hook, timeout: entry.timeout }];
      }
      return [entry];
    });
    return hooks.length ? [{ ...group, hooks }] : [];
  });
  if (entry && !installed) updated.push({ hooks: [entry] });
  return updated;
}

function inspectCodexHooks(codexDir) {
  const hooksPath = path.join(codexDir, 'hooks.json');
  if (!fs.existsSync(codexDir)) {
    return { status: 'unavailable', path: hooksPath, detail: '未检测到 ~/.codex 目录' };
  }
  if (!fs.existsSync(hooksPath)) {
    return { status: 'not_installed', path: hooksPath, events: [], expectedEvents: CODEX_EVENTS };
  }
  const info = inspectClaudeStyleHooks(hooksPath, CODEX_EVENTS, commands => {
    if (process.platform === 'win32' && commands.some(hook => /^\s*["']/.test(hook.commandWindows || hook.command))) {
      return 'PowerShell 命令缺少调用符 &，请重新挂载 Codex 钩子。';
    }
  });
  if (info.status === 'installed') info.configuredAt = Math.floor(fs.statSync(hooksPath, { throwIfNoEntry: false })?.mtimeMs || 0);
  return info;
}

const CODEX_HOOKS_TIMEOUT_MS = 5000;
const CODEX_APP_LOOKUP_TIMEOUT_MS = 4000;
const CODEX_APP_CACHE_MS = 30000;
let codexAppCache = { expiresAt: 0, executable: null, error: null, pending: null };

function packagedCodexExecutable(installLocation) {
  const executable = path.join(installLocation, 'app', 'resources', 'codex.exe');
  if (!fs.existsSync(executable)) throw new Error(`Codex 应用目录中缺少 ${executable}`);
  return executable;
}

function findPackagedCodexExecutable({ env = process.env, spawnProcess = spawn } = {}) {
  if (codexAppCache.pending) return codexAppCache.pending;
  if (Date.now() < codexAppCache.expiresAt) {
    if (codexAppCache.executable) return Promise.resolve(codexAppCache.executable);
    return Promise.reject(new Error(codexAppCache.error));
  }

  const systemRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '$package = Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1; if ($package) { $package.InstallLocation }';
  const pending = new Promise((resolve, reject) => {
    let child;
    let output = '';
    let settled = false;
    let timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) child?.kill();
      error ? reject(error) : resolve(value);
    };

    timer = setTimeout(() => finish(new Error(`Codex 安装目录查询超过 ${CODEX_APP_LOOKUP_TIMEOUT_MS} 毫秒`)), CODEX_APP_LOOKUP_TIMEOUT_MS);
    try {
      child = spawnProcess(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (error) {
      finish(new Error(`无法启动 PowerShell 查询 Codex 安装目录：${error.message}`));
      return;
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 4096) finish(new Error('Codex 安装目录查询返回了过多数据'));
    });
    child.once('error', error => finish(new Error(`无法运行 PowerShell 查询 Codex 安装目录：${error.message}`)));
    child.once('close', (code, signal) => {
      if (code !== 0) return finish(new Error(`Codex 安装目录查询失败（退出码 ${code ?? '未知'}${signal ? `，信号 ${signal}` : ''}）`));
      const installLocation = output.trim();
      if (!installLocation) return finish(new Error('当前 Windows 用户未注册 OpenAI.Codex 桌面应用'));
      try { finish(null, packagedCodexExecutable(installLocation)); }
      catch (error) { finish(error); }
    });
  });
  codexAppCache.pending = pending.then(executable => {
    codexAppCache = { expiresAt: Date.now() + CODEX_APP_CACHE_MS, executable, error: null, pending: null };
    return executable;
  }, error => {
    codexAppCache = { expiresAt: Date.now() + CODEX_APP_CACHE_MS, executable: null, error: error.message, pending: null };
    throw error;
  });
  return codexAppCache.pending;
}

function listCodexHooks(home, options = {}) {
  const platform = options.platform || process.platform;
  const spawnProcess = options.spawnProcess || spawn;
  const resolveFallback = options.resolveFallback || findPackagedCodexExecutable;
  const timeoutMs = options.timeoutMs || CODEX_HOOKS_TIMEOUT_MS;
  return new Promise(resolve => {
    const explicitExecutable = options.executable || process.env.AGENT_TITLE_SYNC_CODEX_EXE;
    let executable = explicitExecutable || (platform === 'win32' ? null : 'codex');
    let packagedExecutable = null;
    let packagedLookupAttempted = false;
    let pathFallbackAttempted = false;
    let packageLookupError = '';
    let settled = false;
    let child;
    let lines;
    let timer;

    const finish = (result, terminate = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines?.close();
      child?.stdout?.destroy();
      if (terminate) child?.kill();
      child?.stdin?.end();
      resolve({ ...result, executable });
    };

    const fail = (errorCode, message, terminate = false) => finish({ hooks: null, errorCode, message }, terminate);
    const protocolError = message => fail('PROTOCOL_ERROR', message || 'Codex app-server 返回了无法识别的 hooks/list 响应');

    const launch = () => {
      if (platform === 'win32' && !explicitExecutable && !packagedLookupAttempted) {
        packagedLookupAttempted = true;
        Promise.resolve().then(() => resolveFallback()).then(found => {
          if (settled) return;
          packagedExecutable = found || null;
          executable = found || 'codex.exe';
          launch();
        }, error => {
          if (settled) return;
          packageLookupError = error.message;
          executable = 'codex.exe';
          launch();
        });
        return;
      }
      try {
        child = spawnProcess(executable, ['app-server', '--listen', 'stdio://'], {
          cwd: home,
          env: { ...process.env, CODEX_HOME: options.codexDir },
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'ignore'],
        });
      } catch (error) {
        onSpawnError(error);
        return;
      }

      lines = createInterface({ input: child.stdout });
      child.once('error', onSpawnError);
      child.once('exit', (code, signal) => fail('PROCESS_EXITED',
        `Codex app-server 在返回钩子列表前退出（退出码 ${code ?? '未知'}${signal ? `，信号 ${signal}` : ''}）`));
      child.stdin.once('error', error => fail('STDIN_ERROR', `无法向 Codex app-server 发送核验请求：${error.message}`));
      lines.on('line', line => {
        let message;
        try { message = JSON.parse(line); } catch { return; }
        if (message.id === 1) {
          if (message.error) return protocolError(`Codex app-server 初始化失败：${message.error.message || JSON.stringify(message.error)}`);
          if (!message.result) return protocolError('Codex app-server 未返回初始化结果');
          try {
            child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
            child.stdin.write(JSON.stringify({ method: 'hooks/list', params: { cwds: [home] }, id: 2 }) + '\n');
          } catch (error) { fail('STDIN_ERROR', `无法向 Codex app-server 发送钩子核验请求：${error.message}`); }
        } else if (message.id === 2) {
          if (message.error) return protocolError(`Codex 拒绝 hooks/list 核验：${message.error.message || JSON.stringify(message.error)}`);
          const loaded = message.result?.data?.[0]?.hooks;
          if (!Array.isArray(loaded)) return protocolError('Codex app-server 未返回预期的 hooks/list 钩子数组');
          const { errors = [], warnings = [] } = message.result.data[0];
          finish({ hooks: loaded, errors, warnings, errorCode: null, message: null });
        }
      });
      timer = setTimeout(() => fail('TIMEOUT', `Codex app-server 在 ${timeoutMs} 毫秒内未返回 hooks/list`, true), timeoutMs);
      child.once('spawn', () => {
        try {
          child.stdin.write(JSON.stringify({ method: 'initialize', params: {
            clientInfo: { name: 'agent_title_sync', version: PACKAGE_VERSION }, capabilities: { experimentalApi: true },
          }, id: 1 }) + '\n');
        } catch (error) { fail('STDIN_ERROR', `无法向 Codex app-server 发送初始化请求：${error.message}`); }
      });
    };

    async function onSpawnError(error) {
      if (error.code === 'ENOENT' && platform === 'win32' && packagedExecutable && !pathFallbackAttempted) {
        pathFallbackAttempted = true;
        clearTimeout(timer);
        lines?.close();
        child?.stdout?.destroy();
        child?.stdin?.end();
        executable = 'codex.exe';
        launch();
        return;
      }
      fail(error.code === 'ENOENT' ? 'EXECUTABLE_NOT_FOUND' : error.code || 'SPAWN_ERROR',
        error.code === 'ENOENT'
          ? `找不到 Codex 可执行文件：${executable}${packageLookupError ? `；桌面应用路径查询失败：${packageLookupError}` : ''}`
          : `无法启动 Codex app-server：${error.message}`);
    }

    launch();
  });
}

export async function getVerifiedHooksStatus(agent = 'all', opts = {}) {
  const hooks = getHooksStatus(agent, opts);
  const info = hooks.codex;
  if (info?.status !== 'installed') return hooks;
  const result = await listCodexHooks(resolveHome(opts), { ...opts.codexVerification, codexDir: path.dirname(info.path) });
  info.verification = result.hooks
    ? { status: 'verified', executable: result.executable, errorCode: null, message: null }
    : { status: 'unavailable', executable: result.executable, errorCode: result.errorCode, message: result.message };
  if (!Array.isArray(result.hooks)) {
    info.status = 'unverified';
    info.detail = `已写入配置，暂时无法核验 Codex 钩子（${result.message}）。请检查 Codex 应用，或在 Codex CLI 内输入 /hooks 查看。`;
    return hooks;
  }
  const expected = CODEX_EVENTS.map(event => event[0].toLowerCase() + event.slice(1));
  const ours = result.hooks.filter(hook => hook?.source === 'user' && hook.sourcePath && path.relative(info.path, hook.sourcePath) === '' &&
    expected.includes(hook.eventName) && isCodexHook(hook));
  info.untrustedEvents = ours.filter(hook => !['trusted', 'managed'].includes(hook.trustStatus)).map(hook => hook.eventName);
  info.disabledEvents = ours.filter(hook => !hook.enabled).map(hook => hook.eventName);
  info.unnamedEvents = ours.filter(hook => !hook.statusMessage).map(hook => hook.eventName);
  info.missingEvents = expected.filter(event => !ours.some(hook => hook.eventName === event));
  const pending = result.hooks.filter(hook => !['trusted', 'managed'].includes(hook?.trustStatus));
  info.onlyTitleHooksPending = pending.length > 0 && pending.every(hook => ours.includes(hook)) &&
    !result.errors.length && !result.warnings.length && !info.disabledEvents.length && !info.missingEvents.length;
  info.expectedCount = expected.length;
  info.trustedEnabledCount = new Set(ours.filter(hook => hook.enabled && ['trusted', 'managed'].includes(hook.trustStatus))
    .map(hook => hook.eventName)).size;
  if (info.disabledEvents.length) {
    info.status = 'disabled';
    info.detail = '在 Codex CLI 内输入 /hooks，启用 Agent Title Sync 的钩子并检查待信任项。';
  } else if (info.untrustedEvents.length) {
    info.status = 'untrusted';
    info.detail = info.onlyTitleHooksPending
      ? '打开 Codex CLI，确认所有待审项均为 Agent Title Sync 后，选择第二项 Trust all and continue。也可输入 /hooks 逐项审核并信任。'
      : '打开 Codex CLI，选择 Review hooks 或输入 /hooks，审核并信任 Agent Title Sync 的钩子。';
  } else if (info.missingEvents.length) {
    info.status = 'partial';
    info.detail = 'Codex 未加载全部标题钩子。请在 Codex CLI 内输入 /hooks，并检查 hooks 功能开关。';
  }
  return hooks;
}

function installCodexHooks(codexDir, opts) {
  const hooksPath = path.join(codexDir, 'hooks.json');
  if (!fs.existsSync(codexDir)) {
    return { ok: false, skipped: true, path: hooksPath, detail: '未检测到 ~/.codex 目录' };
  }
  if (!fs.existsSync(hooksPath)) {
    atomicWriteJson(hooksPath, { hooks: {} });
  }
  const result = installClaudeStyleHooks('codex', hooksPath, CODEX_EVENTS, 'codex-hooks.json', opts);
  return { ...result, detail: '请在 Codex 的 /hooks 中审核并信任 agent-title-sync 钩子。' };
}

function uninstallCodexHooks(codexDir) {
  return uninstallClaudeStyleHooks(path.join(codexDir, 'hooks.json'), CODEX_EVENTS);
}

// ---------- Antigravity hooks (~/.gemini/config/hooks.json) ----------

const AGY_EVENTS = ['PreInvocation', 'Stop'];

function inspectAgyHooks(home) {
  const dir = path.join(home, '.gemini', 'config');
  const hooksPath = path.join(dir, 'hooks.json');
  if (!fs.existsSync(dir)) {
    return { status: 'unavailable', path: hooksPath, detail: '未检测到 ~/.gemini/config 目录' };
  }
  if (!fs.existsSync(hooksPath)) {
    return { status: 'not_installed', path: hooksPath, events: [], expectedEvents: AGY_EVENTS };
  }
  try {
    const data = readJsonSafe(hooksPath);
    const block = data?.[MARKER];
    if (!block) return { status: 'not_installed', path: hooksPath, events: [], expectedEvents: AGY_EVENTS };
    const present = AGY_EVENTS.filter((ev) => Array.isArray(block[ev]) && block[ev].length > 0);
    const status =
      block.enabled === false
        ? 'disabled'
        : present.length === AGY_EVENTS.length
          ? 'installed'
          : 'partial';
    return { status, path: hooksPath, events: present, expectedEvents: AGY_EVENTS };
  } catch (err) {
    return { status: 'error', path: hooksPath, detail: err.message };
  }
}

function installAgyHooks(home, opts) {
  const dir = path.join(home, '.gemini', 'config');
  const hooksPath = path.join(dir, 'hooks.json');
  if (!fs.existsSync(dir)) {
    return { ok: false, skipped: true, path: hooksPath, detail: '未检测到 ~/.gemini/config 目录' };
  }
  const data = fs.existsSync(hooksPath) ? readJsonSafe(hooksPath) : {};
  if (fs.existsSync(hooksPath) && !opts.skipBackup) backupFileOnce(hooksPath, 'antigravity-hooks.json');

  data[MARKER] = {
    enabled: true,
    PreInvocation: [
      {
        type: 'command',
        command: nodeCmd('antigravity', 'PreInvocation', opts),
        timeout: 8,
      },
    ],
    Stop: [
      {
        type: 'command',
        command: nodeCmd('antigravity', 'Stop', opts),
        timeout: 8,
      },
    ],
  };

  atomicWriteJson(hooksPath, data);
  return { ok: true, path: hooksPath, events: AGY_EVENTS };
}

function uninstallAgyHooks(home) {
  const hooksPath = path.join(home, '.gemini', 'config', 'hooks.json');
  if (!fs.existsSync(hooksPath)) return { ok: true, path: hooksPath, removed: 0 };
  const data = readJsonSafe(hooksPath);
  const had = Boolean(data?.[MARKER]);
  if (had) {
    delete data[MARKER];
    atomicWriteJson(hooksPath, data);
  }
  return { ok: true, path: hooksPath, removed: had ? 1 : 0 };
}

// ---------- OpenCode plugin (~/.config/opencode/plugins/agent-title-sync.mjs) ----------

function getOpenCodePaths(home) {
  const cfgDir = path.join(home, '.config', 'opencode');
  const pluginFile = path.join(cfgDir, 'plugins', 'agent-title-sync.mjs');
  return { cfgDir, pluginFile };
}

function inspectOpenCodePlugin(home) {
  const { cfgDir, pluginFile } = getOpenCodePaths(home);
  if (!fs.existsSync(cfgDir)) {
    return { status: 'unavailable', path: pluginFile, detail: '未检测到 ~/.config/opencode 目录' };
  }
  if (!fs.existsSync(pluginFile)) {
    return { status: 'not_installed', path: pluginFile, events: [], expectedEvents: ['session.status', 'session.idle', 'session.error', 'permission.asked'] };
  }
  return {
    status: 'installed',
    path: pluginFile,
    events: ['session.status', 'session.idle', 'session.error', 'permission.asked'],
    expectedEvents: ['session.status', 'session.idle', 'session.error', 'permission.asked'],
  };
}

function installOpenCodePlugin(home) {
  const { cfgDir, pluginFile } = getOpenCodePaths(home);
  if (!fs.existsSync(cfgDir)) {
    return { ok: false, skipped: true, path: pluginFile, detail: '未检测到 ~/.config/opencode 目录' };
  }
  fs.mkdirSync(path.dirname(pluginFile), { recursive: true });
  const targetUrl = pathToFileURL(OPENCODE_PLUGIN_SRC).href;
  const wrapper = `// Auto-generated by agent-title-sync\nexport { default, AgentTitleSyncOpenCodePlugin } from ${JSON.stringify(targetUrl)};\n`;
  fs.writeFileSync(pluginFile, wrapper, 'utf8');
  return { ok: true, path: pluginFile };
}

function uninstallOpenCodePlugin(home) {
  const { pluginFile } = getOpenCodePaths(home);
  if (!fs.existsSync(pluginFile)) return { ok: true, path: pluginFile, removed: 0 };
  fs.unlinkSync(pluginFile);
  return { ok: true, path: pluginFile, removed: 1 };
}

// ---------- Cursor hooks (~/.cursor/hooks.json) ----------

const CURSOR_EVENTS = ['beforeSubmitPrompt', 'stop'];

function inspectCursorHooks(home) {
  const dir = path.join(home, '.cursor');
  const hooksPath = path.join(dir, 'hooks.json');
  if (!fs.existsSync(dir)) {
    return { status: 'unavailable', path: hooksPath, detail: '未检测到 ~/.cursor 目录' };
  }
  if (!fs.existsSync(hooksPath)) {
    return { status: 'not_installed', path: hooksPath, events: [], expectedEvents: CURSOR_EVENTS };
  }
  return inspectClaudeStyleHooks(hooksPath, CURSOR_EVENTS);
}

function installCursorHooks(home, opts) {
  const dir = path.join(home, '.cursor');
  const hooksPath = path.join(dir, 'hooks.json');
  if (!fs.existsSync(dir)) {
    return { ok: false, skipped: true, path: hooksPath, detail: '未检测到 ~/.cursor 目录' };
  }
  if (fs.existsSync(hooksPath) && !opts.skipBackup) backupFileOnce(hooksPath, 'cursor-hooks.json');
  const data = fs.existsSync(hooksPath) ? readJsonSafe(hooksPath) : { version: 1, hooks: {} };
  if (!data.version) data.version = 1;
  if (!data.hooks || typeof data.hooks !== 'object') data.hooks = {};

  for (const ev of CURSOR_EVENTS) {
    const existing = Array.isArray(data.hooks[ev]) ? data.hooks[ev] : [];
    const cleaned = existing.filter((item) => !isOurHookEntry(item));
    cleaned.push({ command: nodeCmd('cursor', ev, opts) });
    data.hooks[ev] = cleaned;
  }

  atomicWriteJson(hooksPath, data);
  return { ok: true, path: hooksPath, events: CURSOR_EVENTS };
}

function uninstallCursorHooks(home) {
  const hooksPath = path.join(home, '.cursor', 'hooks.json');
  return uninstallClaudeStyleHooks(hooksPath, CURSOR_EVENTS);
}

// ---------- Gemini CLI hooks (~/.gemini/settings.json) ----------

const GEMINI_EVENTS = ['BeforeAgent', 'AfterAgent'];

function inspectGeminiHooks(home) {
  const settingsPath = path.join(home, '.gemini', 'settings.json');
  return inspectClaudeStyleHooks(settingsPath, GEMINI_EVENTS);
}

function installGeminiHooks(home, opts) {
  const settingsPath = path.join(home, '.gemini', 'settings.json');
  return installClaudeStyleHooks('gemini', settingsPath, GEMINI_EVENTS, 'gemini-settings.json', opts);
}

function uninstallGeminiHooks(home) {
  const settingsPath = path.join(home, '.gemini', 'settings.json');
  return uninstallClaudeStyleHooks(settingsPath, GEMINI_EVENTS);
}

// ---------- DeepSeek Harness Cordis plugin (~/.dsh/profiles/{desktop,headless,web}) ----------

const DSH_BEGIN = '# agent-title-sync:begin';
const DSH_END = '# agent-title-sync:end';

function getDshProfileTargets(home) {
  const profilesDir = path.join(home, '.dsh', 'profiles');
  if (!fs.existsSync(profilesDir)) return [];
  const targets = [];
  for (const name of ['desktop', 'headless', 'web']) {
    const dir = path.join(profilesDir, name);
    const patchYml = path.join(dir, 'cordis.patch.yml');
    if (fs.existsSync(patchYml)) {
      targets.push({ name, dir, patchYml, nodeModules: path.join(dir, 'node_modules') });
    }
  }
  return targets;
}

function ensureDshPluginLink(nodeModulesDir) {
  fs.mkdirSync(nodeModulesDir, { recursive: true });
  const dest = path.join(nodeModulesDir, DSH_PLUGIN_NAME);
  try {
    const lst = fs.lstatSync(dest);
    if (lst.isSymbolicLink()) {
      const target = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
      if (target.toLowerCase() === path.resolve(DSH_PLUGIN_SRC).toLowerCase()) return true;
      fs.unlinkSync(dest);
    } else {
      fs.rmSync(dest, { recursive: true, force: true });
    }
  } catch {
    // does not exist yet
  }
  fs.symlinkSync(DSH_PLUGIN_SRC, dest, process.platform === 'win32' ? 'junction' : 'dir');
  return true;
}

function inspectDshPlugin(home) {
  const targets = getDshProfileTargets(home);
  const profilesDir = path.join(home, '.dsh', 'profiles');
  if (targets.length === 0) {
    return { status: 'unavailable', path: profilesDir, detail: '未检测到 ~/.dsh/profiles' };
  }
  const installed = [];
  for (const t of targets) {
    const txt = fs.readFileSync(t.patchYml, 'utf8');
    const linkOk = fs.existsSync(path.join(t.nodeModules, DSH_PLUGIN_NAME, 'index.mjs'));
    if (txt.includes(DSH_BEGIN) && linkOk) installed.push(t.name);
  }
  const status =
    installed.length === targets.length
      ? 'installed'
      : installed.length > 0
        ? 'partial'
        : 'not_installed';
  return {
    status,
    path: targets[0].patchYml,
    profiles: installed,
    expectedProfiles: targets.map((t) => t.name),
  };
}

function installDshPlugin(home, opts) {
  const targets = getDshProfileTargets(home);
  const profilesDir = path.join(home, '.dsh', 'profiles');
  if (targets.length === 0) {
    return { ok: false, skipped: true, path: profilesDir, detail: '未检测到 ~/.dsh/profiles' };
  }
  const block = [
    DSH_BEGIN,
    '- insert:',
    '    - id: agent-title-sync',
    `      name: ${DSH_PLUGIN_NAME}`,
    '      inject: [ sessions, sessionTitle ]',
    DSH_END,
  ].join('\n');

  const updated = [];
  for (const t of targets) {
    if (!opts.skipBackup) backupFileOnce(t.patchYml, `dsh-${t.name}-cordis.patch.yml`);
    ensureDshPluginLink(t.nodeModules);
    let txt = fs.readFileSync(t.patchYml, 'utf8');
    const blockRx = new RegExp(`\\r?\\n?${DSH_BEGIN}[\\s\\S]*?${DSH_END}\\r?\\n?`, 'g');
    txt = txt.replace(blockRx, '').trimEnd();
    txt = `${txt}\n\n${block}\n`;
    fs.writeFileSync(t.patchYml, txt, 'utf8');
    updated.push(t.name);
  }
  return { ok: true, profiles: updated, note: '重启 DeepSeek Harness 后新插件即生效；历史冷会话也可直接清洗' };
}

function uninstallDshPlugin(home) {
  const targets = getDshProfileTargets(home);
  const blockRx = new RegExp(`\\r?\\n?${DSH_BEGIN}[\\s\\S]*?${DSH_END}\\r?\\n?`, 'g');
  let removed = 0;
  for (const t of targets) {
    const txt = fs.readFileSync(t.patchYml, 'utf8');
    if (txt.includes(DSH_BEGIN)) {
      const next = txt.replace(blockRx, '\n').trimEnd() + '\n';
      fs.writeFileSync(t.patchYml, next, 'utf8');
      removed++;
    }
    const linkPath = path.join(t.nodeModules, DSH_PLUGIN_NAME);
    try { fs.rmSync(linkPath, { recursive: true, force: true }); } catch {}
  }
  return { ok: true, removed };
}

// ---------- WorkBuddy / CodeBuddy (~/.workbuddy & ~/.workbuddy-ai, plus ~/.codebuddy if DB present) ----------

const WB_EVENTS = ['UserPromptSubmit', 'PermissionRequest', 'Stop'];

function getWorkbuddySettingsFiles(home) {
  const candidates = [
    { tag: 'workbuddy-settings.json', fp: path.join(home, '.workbuddy', 'settings.json') },
    { tag: 'workbuddy-ai-settings.json', fp: path.join(home, '.workbuddy-ai', 'settings.json') },
  ];
  const cbSettings = path.join(home, '.codebuddy', 'settings.json');
  const cbHasDb =
    fs.existsSync(path.join(home, '.codebuddy', 'codebuddy.db')) ||
    fs.existsSync(path.join(home, '.codebuddy', 'workbuddy.db'));
  if (fs.existsSync(cbSettings) && (cbHasDb || candidates.every((c) => !fs.existsSync(c.fp)))) {
    candidates.push({ tag: 'codebuddy-settings.json', fp: cbSettings });
  }
  return candidates.filter((x) => fs.existsSync(x.fp));
}

function inspectWorkbuddyHooks(home) {
  const files = getWorkbuddySettingsFiles(home);
  if (files.length === 0) {
    return { status: 'unavailable', path: path.join(home, '.workbuddy', 'settings.json'), detail: '未检测到 WorkBuddy / CodeBuddy 配置' };
  }
  const details = files.map((f) => inspectClaudeStyleHooks(f.fp, WB_EVENTS));
  const allInstalled = details.every((d) => d.status === 'installed');
  const anyInstalled = details.some((d) => d.status === 'installed' || d.status === 'partial');
  return {
    status: allInstalled ? 'installed' : anyInstalled ? 'partial' : 'not_installed',
    path: files.map((f) => f.fp).join(' ; '),
    variants: details,
  };
}

function installWorkbuddyHooks(home, opts) {
  const files = getWorkbuddySettingsFiles(home);
  if (files.length === 0) {
    return { ok: false, skipped: true, detail: '未检测到 WorkBuddy / CodeBuddy 配置文件' };
  }
  const results = files.map((f) => installClaudeStyleHooks('workbuddy', f.fp, WB_EVENTS, f.tag, opts));
  return { ok: results.every((r) => r.ok), variants: results };
}

function uninstallWorkbuddyHooks(home) {
  const files = getWorkbuddySettingsFiles(home);
  const results = files.map((f) => uninstallClaudeStyleHooks(f.fp, WB_EVENTS));
  return { ok: true, variants: results };
}

// ---------- Public unified API ----------

const CLAUDE_EVENTS = ['UserPromptSubmit', 'PermissionRequest', 'Stop', 'StopFailure'];

export function getHooksStatus(agent = 'all', opts = {}) {
  const home = resolveHome(opts);
  const agents = agent && agent !== 'all' ? [agent] : SUPPORTED_AGENTS;
  const out = {};
  for (const ag of agents) {
    let info;
    if (ag === 'claude') info = inspectClaudeStyleHooks(path.join(home, '.claude', 'settings.json'), CLAUDE_EVENTS);
    else if (ag === 'codex') info = inspectCodexHooks(codexDirectory(opts));
    else if (ag === 'antigravity') info = inspectAgyHooks(home);
    else if (ag === 'opencode') info = inspectOpenCodePlugin(home);
    else if (ag === 'cursor') info = inspectCursorHooks(home);
    else if (ag === 'gemini') info = inspectGeminiHooks(home);
    else if (ag === 'dsh') info = inspectDshPlugin(home);
    else if (ag === 'workbuddy') info = inspectWorkbuddyHooks(home);
    else info = { status: 'unsupported' };
    out[ag] = { agent: ag, label: AGENT_LABELS[ag] || ag, ...info };
  }
  return out;
}

export function installHooks(agent = 'all', opts = {}) {
  const home = resolveHome(opts);
  if (!opts.runnerShim) ensureRunnerShim();
  const agents = agent && agent !== 'all' ? [agent] : SUPPORTED_AGENTS;
  const out = {};
  for (const ag of agents) {
    if (ag === 'claude') out[ag] = installClaudeStyleHooks('claude', path.join(home, '.claude', 'settings.json'), CLAUDE_EVENTS, 'claude-settings.json', opts);
    else if (ag === 'codex') out[ag] = installCodexHooks(codexDirectory(opts), opts);
    else if (ag === 'antigravity') out[ag] = installAgyHooks(home, opts);
    else if (ag === 'opencode') out[ag] = installOpenCodePlugin(home);
    else if (ag === 'cursor') out[ag] = installCursorHooks(home, opts);
    else if (ag === 'gemini') out[ag] = installGeminiHooks(home, opts);
    else if (ag === 'dsh') out[ag] = installDshPlugin(home, opts);
    else if (ag === 'workbuddy') out[ag] = installWorkbuddyHooks(home, opts);
  }
  return out;
}

export async function installAndVerifyHooks(agent = 'all', opts = {}) {
  let installOptions = opts;
  if (agent === 'codex' || agent === 'all') {
    const hookPath = path.join(codexDirectory(opts), 'hooks.json');
    const existing = readJsonSafe(hookPath)?.hooks;
    const unnamed = CODEX_EVENTS.filter(event => Array.isArray(existing?.[event]) && existing[event].some(group =>
      Array.isArray(group?.hooks) && group.hooks.some(hook => isCodexHook(hook) && !hook.statusMessage)));
    if (unnamed.length) {
      const { codex } = await getVerifiedHooksStatus('codex', opts);
      const labelUntrusted = unnamed.filter(event => codex.untrustedEvents?.includes(event[0].toLowerCase() + event.slice(1)));
      installOptions = { ...opts, labelUntrusted };
    }
  }
  const result = installHooks(agent, installOptions);
  if (!result.codex?.ok) return result;

  const { codex } = await getVerifiedHooksStatus('codex', opts);
  const ready = codex.status === 'installed';
  result.codex.hookStatus = codex;
  result.codex.ready = ready;
  result.codex.detail = ready
    ? `${codex.trustedEnabledCount}/${codex.expectedCount} 条 Codex 钩子已受信任并启用。请在新会话发送消息，查看实际触发记录。`
    : codex.detail || 'Codex 钩子配置不完整，请重新检查。';
  return result;
}

export function uninstallHooks(agent = 'all', opts = {}) {
  const home = resolveHome(opts);
  const agents = agent && agent !== 'all' ? [agent] : SUPPORTED_AGENTS;
  const out = {};
  for (const ag of agents) {
    if (ag === 'claude') out[ag] = uninstallClaudeStyleHooks(path.join(home, '.claude', 'settings.json'), CLAUDE_EVENTS);
    else if (ag === 'codex') out[ag] = uninstallCodexHooks(codexDirectory(opts));
    else if (ag === 'antigravity') out[ag] = uninstallAgyHooks(home);
    else if (ag === 'opencode') out[ag] = uninstallOpenCodePlugin(home);
    else if (ag === 'cursor') out[ag] = uninstallCursorHooks(home);
    else if (ag === 'gemini') out[ag] = uninstallGeminiHooks(home);
    else if (ag === 'dsh') out[ag] = uninstallDshPlugin(home);
    else if (ag === 'workbuddy') out[ag] = uninstallWorkbuddyHooks(home);
  }
  return out;
}
