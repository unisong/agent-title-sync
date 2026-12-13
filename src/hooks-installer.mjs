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
    const present = events.filter((ev) => Array.isArray(hooks[ev]) && hooks[ev].some(isOurHookEntry));
    const status = present.length === events.length ? 'installed' : present.length > 0 ? 'partial' : 'not_installed';
    const info = { status, path: settingsPath, events: present, expectedEvents: events };
    if (inspectCommands) {
      const commands = present.flatMap(event => hooks[event].flatMap(group => group?.hooks || [])).filter(isOurHookEntry);
      const detail = inspectCommands(commands);
      if (detail) return { ...info, status: 'error', detail };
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
  if (!data.hooks || typeof data.hooks !== 'object') data.hooks = {};

  for (const ev of events) {
    const existing = Array.isArray(data.hooks[ev]) ? data.hooks[ev] : [];
    const index = agent === 'codex' ? existing.findIndex(isOurHookEntry) : -1;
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
    cleaned.splice(index === -1 ? cleaned.length : index, 0, entry);
    data.hooks[ev] = cleaned;
  }

  atomicWriteJson(settingsPath, data);
  return { ok: true, path: settingsPath, events };
}

function uninstallClaudeStyleHooks(settingsPath, events) {
  if (!fs.existsSync(settingsPath)) return { ok: true, path: settingsPath, removed: 0 };
  const data = readJsonSafe(settingsPath);
  if (!data?.hooks || typeof data.hooks !== 'object') return { ok: true, path: settingsPath, removed: 0 };
  let removed = 0;
  for (const ev of events) {
    if (!Array.isArray(data.hooks[ev])) continue;
    const before = data.hooks[ev].length;
    data.hooks[ev] = data.hooks[ev].filter((item) => !isOurHookEntry(item));
    removed += before - data.hooks[ev].length;
    if (data.hooks[ev].length === 0) delete data.hooks[ev];
  }
  if (Object.keys(data.hooks).length === 0) delete data.hooks;
  atomicWriteJson(settingsPath, data);
  return { ok: true, path: settingsPath, removed };
}

// ---------- Codex hooks (~/.codex/hooks.json) ----------

const CODEX_EVENTS = ['UserPromptSubmit', 'PermissionRequest', 'Stop', 'Interrupt'];

function inspectCodexHooks(home) {
  const codexDir = path.join(home, '.codex');
  const hooksPath = path.join(codexDir, 'hooks.json');
  if (!fs.existsSync(codexDir)) {
    return { status: 'unavailable', path: hooksPath, detail: '未检测到 ~/.codex 目录' };
  }
  if (!fs.existsSync(hooksPath)) {
    return { status: 'not_installed', path: hooksPath, events: [], expectedEvents: CODEX_EVENTS };
  }
  return inspectClaudeStyleHooks(hooksPath, CODEX_EVENTS, commands => {
    if (process.platform === 'win32' && commands.some(hook => /^\s*["']/.test(hook.commandWindows || hook.command))) {
      return 'PowerShell 命令缺少调用符 &，请重新挂载 Codex 钩子。';
    }
  });
}

function listCodexHooks(home) {
  return new Promise(resolve => {
    const child = spawn(process.platform === 'win32' ? 'codex.exe' : 'codex', ['app-server', '--listen', 'stdio://'], {
      cwd: home,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 5000,
    });
    const lines = createInterface({ input: child.stdout });
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      lines.close();
      child.stdout.destroy();
      child.stdin.end();
      resolve(result);
    };
    child.once('error', () => finish(null));
    child.once('exit', () => finish(null));
    child.stdin.once('error', () => finish(null));
    const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + '\n');
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id === 1 && message.result) {
        send('initialized', {});
        send('hooks/list', { cwds: [home] }, 2);
      } else if (message.id === 2 || message.error) {
        finish(message.result?.data?.[0]?.hooks ?? null);
      }
    });
    send('initialize', { clientInfo: { name: 'agent_title_sync', version: PACKAGE_VERSION }, capabilities: { experimentalApi: true } }, 1);
  });
}

export async function getVerifiedHooksStatus(agent = 'all') {
  const hooks = getHooksStatus(agent);
  const info = hooks.codex;
  if (info?.status !== 'installed') return hooks;
  const loaded = await listCodexHooks(os.homedir()).catch(() => null);
  if (!Array.isArray(loaded)) {
    info.status = 'unverified';
    info.detail = '已写入配置，无法通过 Codex hooks/list 核实是否获信任。请在 Codex 的 /hooks 中检查。';
    return hooks;
  }
  const expected = CODEX_EVENTS.map(event => event[0].toLowerCase() + event.slice(1));
  const ours = loaded.filter(hook => hook?.source === 'user' && hook.sourcePath && path.relative(info.path, hook.sourcePath) === '' &&
    expected.includes(hook.eventName) && isOurHookEntry(hook));
  info.untrustedEvents = ours.filter(hook => !['trusted', 'managed'].includes(hook.trustStatus)).map(hook => hook.eventName);
  info.disabledEvents = ours.filter(hook => !hook.enabled).map(hook => hook.eventName);
  info.expectedCount = expected.length;
  info.trustedEnabledCount = new Set(ours.filter(hook => hook.enabled && ['trusted', 'managed'].includes(hook.trustStatus))
    .map(hook => hook.eventName)).size;
  if (info.disabledEvents.length) {
    info.status = 'disabled';
    info.detail = '请在 Codex 的 /hooks 中检查并启用已禁用的标题钩子。';
  } else if (info.untrustedEvents.length) {
    info.status = 'untrusted';
    info.detail = '请在 Codex 的 /hooks 中审核并信任 agent-title-sync 钩子，重新挂载不能代替授权。';
  } else if (expected.some(event => !ours.some(hook => hook.eventName === event))) {
    info.status = 'partial';
    info.detail = 'Codex 未加载全部标题钩子，请检查 /hooks 和 hooks 功能开关。';
  }
  return hooks;
}

function installCodexHooks(home, opts) {
  const codexDir = path.join(home, '.codex');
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

function uninstallCodexHooks(home) {
  return uninstallClaudeStyleHooks(path.join(home, '.codex', 'hooks.json'), CODEX_EVENTS);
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
    else if (ag === 'codex') info = inspectCodexHooks(home);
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
    else if (ag === 'codex') out[ag] = installCodexHooks(home, opts);
    else if (ag === 'antigravity') out[ag] = installAgyHooks(home, opts);
    else if (ag === 'opencode') out[ag] = installOpenCodePlugin(home);
    else if (ag === 'cursor') out[ag] = installCursorHooks(home, opts);
    else if (ag === 'gemini') out[ag] = installGeminiHooks(home, opts);
    else if (ag === 'dsh') out[ag] = installDshPlugin(home, opts);
    else if (ag === 'workbuddy') out[ag] = installWorkbuddyHooks(home, opts);
  }
  return out;
}

export function uninstallHooks(agent = 'all', opts = {}) {
  const home = resolveHome(opts);
  const agents = agent && agent !== 'all' ? [agent] : SUPPORTED_AGENTS;
  const out = {};
  for (const ag of agents) {
    if (ag === 'claude') out[ag] = uninstallClaudeStyleHooks(path.join(home, '.claude', 'settings.json'), CLAUDE_EVENTS);
    else if (ag === 'codex') out[ag] = uninstallCodexHooks(home);
    else if (ag === 'antigravity') out[ag] = uninstallAgyHooks(home);
    else if (ag === 'opencode') out[ag] = uninstallOpenCodePlugin(home);
    else if (ag === 'cursor') out[ag] = uninstallCursorHooks(home);
    else if (ag === 'gemini') out[ag] = uninstallGeminiHooks(home);
    else if (ag === 'dsh') out[ag] = uninstallDshPlugin(home);
    else if (ag === 'workbuddy') out[ag] = uninstallWorkbuddyHooks(home);
  }
  return out;
}
