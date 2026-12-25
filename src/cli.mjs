import {
  SUPPORTED_AGENTS,
  MIN_TITLE_CHARS,
  MAX_TITLE_CHARS,
  AGENT_LABELS,
  PROVIDER_PRESETS,
  resolveProviderPreset,
  loadConfig,
  publicConfig,
  updateConfig,
  readEventLogs,
  appendEventLog,
  saveAgyEndpoint,
} from './config.mjs';
import {
  handleHookEvent,
  runAsyncWorker,
  listAllSessions,
  getSessionHistory,
  renameSession,
  lockSession,
  backfillSessions,
  scanOutdatedTitles,
  getSyncHealth,
  reconcileCodex,
  restyleSessions,
  restoreSnapshot,
  ensureRunnerShim,
} from './engine.mjs';
import { getHooksStatus, getVerifiedHooksStatus, installAndVerifyHooks, uninstallHooks } from './hooks-installer.mjs';
import { testLlmConnection } from './llm.mjs';
import { pingEndpoint as pingAgy } from './adapters/antigravity.mjs';
import { startWebUi } from './web-ui.mjs';
import { startMcpServer } from './mcp-server.mjs';

async function readStdinText() {
  if (process.stdin.isTTY) return '';
  return await new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, 1500);
    timer.unref?.();
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

function parseFlags(args) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

async function probeLocalGateways() {
  const candidates = [
    { name: 'Magpie Local Gateway', baseUrl: 'http://127.0.0.1:3425/v1', probe: 'http://127.0.0.1:3425/v1/models' },
    { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', probe: 'http://127.0.0.1:11434/v1/models' },
    { name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', probe: 'http://127.0.0.1:1234/v1/models' },
  ];
  const detected = [];
  for (const c of candidates) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1200);
    try {
      const resp = await fetch(c.probe, { signal: ctrl.signal });
      if (resp.ok) {
        const data = await resp.json().catch(() => ({}));
        const models = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean) : [];
        detected.push({ name: c.name, baseUrl: c.baseUrl, sampleModels: models.slice(0, 5) });
      }
    } catch {
      // not running
    } finally {
      clearTimeout(timer);
    }
  }
  return detected;
}

async function runInit(flags) {
  const shim = ensureRunnerShim();
  const gateways = await probeLocalGateways();

  const patch = {};
  const llmPatch = {};
  if (flags.preset) {
    const preset = resolveProviderPreset(flags.preset);
    llmPatch.baseUrl = preset.baseUrl;
    llmPatch.model = preset.model;
    if (!flags['api-key'] && preset.envKey && process.env[preset.envKey]) {
      llmPatch.apiKey = process.env[preset.envKey];
    }
  }
  if (flags['base-url']) llmPatch.baseUrl = flags['base-url'];
  else if (!llmPatch.baseUrl && !loadConfig().llm?.baseUrl && gateways.length > 0) llmPatch.baseUrl = gateways[0].baseUrl;
  if (flags.model) llmPatch.model = flags.model;
  if (flags['api-key']) llmPatch.apiKey = flags['api-key'];
  if (flags.lang) llmPatch.language = flags.lang;
  if (Object.keys(llmPatch).length) patch.llm = llmPatch;
  if (flags.style) patch.prefixStyle = flags.style;

  const cfg = publicConfig(Object.keys(patch).length ? updateConfig(patch) : loadConfig());
  let installResult = null;
  if (flags['install-hooks']) {
    installResult = await installAndVerifyHooks(typeof flags['install-hooks'] === 'string' ? flags['install-hooks'] : 'all');
  }
  const verifiedCodex = installResult?.codex?.hookStatus;
  const hooks = verifiedCodex
    ? { ...getHooksStatus('all'), codex: verifiedCodex }
    : await getVerifiedHooksStatus('all');
  const detectedAgents = Object.values(hooks).filter((h) => h.status !== 'unavailable');

  const nodeBin = process.execPath.replace(/\\/g, '/');
  const shimNorm = shim.replace(/\\/g, '/');

  console.log(
    JSON.stringify(
      {
        ok: true,
        runnerShim: shim,
        detectedGateways: gateways,
        detectedAgents: detectedAgents.map((a) => ({ agent: a.agent, label: a.label, hookStatus: a.status })),
        activeConfig: {
          enabled: cfg.enabled,
          prefixStyle: cfg.prefixStyle,
          language: cfg.llm.language,
          baseUrl: cfg.llm.baseUrl,
          model: cfg.llm.model,
        },
        installResult,
        mcpConfigSnippet: {
          mcpServers: {
            'agent-titles': {
              command: nodeBin,
              args: ['--no-warnings', shimNorm, 'mcp'],
            },
          },
        },
        magpieRegisterCommand: `magpie library mcp add agent-titles --local -- "${nodeBin}" --no-warnings "${shimNorm}" mcp`,
      },
      null,
      2,
    ),
  );
}

async function main() {
  ensureRunnerShim();
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    saveAgyEndpoint(process.env.ANTIGRAVITY_LS_ADDRESS, process.env.ANTIGRAVITY_CSRF_TOKEN);
  }

  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parseFlags(rest);

  if (cmd === 'mcp') {
    startMcpServer();
    return;
  }

  if (cmd === 'init') {
    await runInit(flags);
    return;
  }

  if (cmd === 'hook') {
    const [agent, event] = pos;
    const raw = await readStdinText();
    let payload = {};
    if (raw.trim()) {
      try { payload = JSON.parse(raw); } catch {}
    }
    try {
      const out = await handleHookEvent(agent, event, payload);
      process.stdout.write(JSON.stringify(out || {}) + '\n');
    } catch (err) {
      appendEventLog({ agent, event, action: 'hook', ok: false, error: err.message });
      const fallback =
        agent === 'antigravity' && String(event).toLowerCase() === 'stop'
          ? { decision: '' }
          : agent === 'cursor' && String(event).toLowerCase() === 'beforesubmitprompt'
            ? { continue: true }
            : {};
      process.stdout.write(JSON.stringify(fallback) + '\n');
    }
    return;
  }

  if (cmd === 'worker') {
    const b64 = pos[0];
    if (!b64) return;
    try {
      const job = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
      await runAsyncWorker(job);
    } catch {
      // never throw uncaught error in detached worker
    }
    return;
  }

  if (cmd === 'ui') {
    const openBrowser = !flags['no-open'];
    const { url } = await startWebUi({ port: flags.port, openBrowser, restartId: flags['update-restart'] });
    if (!openBrowser || process.stdout.isTTY) {
      console.log(`Agent Title Sync Web UI listening on ${url}`);
    }
    return;
  }

  if (cmd === 'status') {
    const cfg = loadConfig();
    const [hooks, agy, syncHealth] = await Promise.all([getVerifiedHooksStatus('all'), pingAgy(), getSyncHealth()]);
    const out = { config: publicConfig(cfg), hooks, antigravityRpc: agy, syncHealth };
    if (flags['test-llm']) out.llmTest = await testLlmConnection(cfg);
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === 'test-llm') {
    const res = await testLlmConnection(loadConfig());
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === 'hooks') {
    const [action = 'status', agent = 'all'] = pos;
    if (action === 'install') console.log(JSON.stringify(await installAndVerifyHooks(agent), null, 2));
    else if (action === 'uninstall') console.log(JSON.stringify(uninstallHooks(agent), null, 2));
    else console.log(JSON.stringify(await getVerifiedHooksStatus(agent), null, 2));
    return;
  }

  if (cmd === 'list') {
    const list = await listAllSessions({
      agent: flags.agent || pos[0] || 'all',
      status: flags.status || 'all',
      attention: flags.attention === true ? 'attention' : flags.attention,
      duplicates: flags.duplicates === true || flags.duplicates === 'true',
      query: flags.query || '',
      limit: Number(flags.limit || 20),
      offset: Number(flags.offset || 0),
      includeInternal: flags['include-internal'] === true || flags['include-internal'] === 'true',
    });
    console.log(JSON.stringify(list, null, 2));
    return;
  }

  if (cmd === 'history') {
    const [agent, sessionId] = pos;
    if (!SUPPORTED_AGENTS.includes(agent) || !sessionId?.trim()) throw new Error('请指定 Agent 和会话 ID');
    if (Object.keys(flags).some(flag => !['variant', 'before-id'].includes(flag))) {
      throw new Error('history 仅支持 --variant 和 --before-id，恢复标题请在 Web 管理台确认');
    }
    const cursor = flags['before-id'];
    const beforeId = /^\d+$/.test(cursor) ? Number(cursor) : cursor;
    const history = await getSessionHistory(agent, sessionId, { variant: flags.variant, beforeId });
    console.log(JSON.stringify(history, null, 2));
    return;
  }

  if (cmd === 'rename') {
    const [agent, sessionId, ...titleParts] = pos;
    const title = titleParts.join(' ');
    const res = await renameSession(agent, sessionId, title, {
      status: flags.status,
      lock: flags.lock !== undefined ? flags.lock !== 'false' : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === 'lock') {
    const [agent, sessionId, val = 'true'] = pos;
    if (!['true', 'false', 'full'].includes(val)) throw new Error('锁定模式必须为 true、false 或 full');
    console.log(JSON.stringify(await lockSession(agent, sessionId, val !== 'false', val === 'full'), null, 2));
    return;
  }

  if (['backfill', 'reconcile', 'restyle'].includes(cmd)) {
    const agent = flags.agent || pos[0] || 'all';
    if (!['all', ...SUPPORTED_AGENTS].includes(agent)) throw new Error('无效的 Agent');
    if (cmd === 'reconcile' && !['all', 'codex'].includes(agent)) throw new Error('reconcile 仅支持 Codex');
    const limit = flags.limit !== undefined ? Number(flags.limit) : flags.all ? 0 : 10;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('limit 必须为非负整数');
    const apply = flags.apply === true || flags.apply === 'true';
    const outdatedOnly = flags['outdated-only'] === true || flags['outdated-only'] === 'true';
    const scanOnly = flags['scan-only'] === true || flags['scan-only'] === 'true';
    if (cmd !== 'backfill' && (outdatedOnly || scanOnly)) throw new Error('--outdated-only 和 --scan-only 仅适用于 backfill');
    if (scanOnly && !outdatedOnly) throw new Error('--scan-only 需要同时指定 --outdated-only');
    if (scanOnly && apply) throw new Error('--scan-only 不能与 --apply 同时使用');
    const sessionIds = typeof flags.ids === 'string' ? flags.ids.split(',').map(id => id.trim()).filter(Boolean) : undefined;
    if (flags.ids !== undefined && !sessionIds?.length) throw new Error('--ids 需要一个或多个会话 ID');
    let res;
    if (cmd === 'reconcile') res = await reconcileCodex({ apply, limit, sessionIds });
    else if (cmd === 'restyle') res = await restyleSessions({ agent, apply, limit, sessionIds });
    else if (scanOnly) res = await scanOutdatedTitles({ agent, limit, sessionIds });
    else {
      res = await backfillSessions({
        agent, limit, sessionIds, outdatedOnly,
        dryRun: !apply,
        onlyNeedsFix: !flags.all && !outdatedOnly,
        concurrency: Number(flags.concurrency || 6),
        onProgress: progress => process.stderr.write(`[${progress.stage}] ${progress.done}/${progress.total}\n`),
      });
    }
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'restore') {
    const snap = pos[0];
    const res = await restoreSnapshot(snap);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'config') {
    if (flags.agent && !SUPPORTED_AGENTS.includes(flags.agent)) throw new Error('无效的 Agent');
    const patch = {};
    const llmPatch = {};
    if (flags.preset) {
      const preset = resolveProviderPreset(flags.preset);
      llmPatch.baseUrl = preset.baseUrl;
      llmPatch.model = preset.model;
    }
    if (flags.model) llmPatch.model = flags.model;
    if (flags['base-url']) llmPatch.baseUrl = flags['base-url'];
    if (flags['api-key'] !== undefined) llmPatch.apiKey = flags['api-key'] === true ? '' : String(flags['api-key']);
    if (flags.lang) llmPatch.language = flags.lang;
    if (flags['max-title-chars'] !== undefined) llmPatch.maxTitleChars = Number(flags['max-title-chars']);
    if (flags['stall-minutes'] !== undefined) patch.stallMinutes = Number(flags['stall-minutes']);
    if (Object.keys(llmPatch).length) patch.llm = llmPatch;
    const options = {};
    const fields = { length: 'titleLength', 'title-style': 'titleStyle', style: 'prefixStyle', position: 'prefixPosition',
      protection: 'protectionMode', 'progress-mode': 'progressMode' };
    for (const [flag, field] of Object.entries(fields)) {
      if (flags[flag] !== undefined) options[field] = flags.agent && flags[flag] === 'inherit' ? null : flags[flag];
    }
    if (flags.enabled !== undefined) options.enabled = flags.enabled !== 'false';
    if (flags.agent && Object.keys(options).length) patch.agents = { [flags.agent]: options };
    else Object.assign(patch, options);
    const cfg = Object.keys(patch).length ? updateConfig(patch) : loadConfig();
    console.log(JSON.stringify(publicConfig(cfg), null, 2));
    return;
  }

  if (cmd === 'logs') {
    console.log(JSON.stringify(readEventLogs(Number(flags.limit || 30)), null, 2));
    return;
  }

  console.log(`agent-title-sync — 多 Agent 统一母语标题与任务状态管理引擎
内置支持 Agent (${SUPPORTED_AGENTS.length}): ${SUPPORTED_AGENTS.map((a) => `${a} (${AGENT_LABELS[a]})`).join(', ')}

用法:
  init [--preset ${Object.keys(PROVIDER_PRESETS).join('|')}] [--base-url URL] [--model ID] [--api-key KEY] [--lang zh-CN|ja|ko|en] [--install-hooks]
                                            探测本地网关与已装 Agent 并输出 MCP 配置
  status [--test-llm]                       查看全局状态、各 Agent 钩子健康度与连通性
  test-llm                                  测试摘要模型连通性与防跑偏效果
  hooks <status|install|uninstall> [agent]  安全查看/挂载/卸载钩子（不触碰其他已有钩子）
  list [--agent <ag>] [--status <st>] [--query TEXT] [--limit N] [--offset N] [--include-internal] [--duplicates]
       [--attention [attention|permission|waiting|review|error|stalled]]
                                            --status protected 查看受保护标题，unverified 仅看来源待核实的标题
  history <agent> <id> [--variant VARIANT] [--before-id ID]  查看标题历史，恢复请在 Web 管理台确认
  rename <agent> <id> <title> [--status running|waiting|done|error|none]
  lock <agent> <id> <true|false|full>       仅锁文字、解锁或完全锁定（含状态）
  reconcile [--limit N] [--ids id1,id2] [--apply]   核对 Codex 会话状态，默认预览
  restyle [--agent <ag>] [--limit N] [--ids id1,id2] [--apply]  重排已有标题，默认预览
  backfill [--agent <ag>] [--limit N] [--all] [--ids id1,id2] [--outdated-only] [--apply]
                                            默认预览，--outdated-only 仅更新旧版标题，--apply 写回前保存快照
  backfill --outdated-only --scan-only      只读扫描，不调用模型。--limit 0 扫描全部
  restore <snapshot.json>                   从快照一键还原历史旧标题
  config [--preset ${Object.keys(PROVIDER_PRESETS).join('|')}] [--base-url URL] [--model ID] [--api-key KEY] [--lang zh-CN] [--max-title-chars ${MIN_TITLE_CHARS}..${MAX_TITLE_CHARS}]
  config [--agent <ag>] [--length short|standard|detailed] [--title-style topic|action|question|result|natural|keywords|project]
         [--style emoji|plain|bracket|focus|off|custom] [--position prefix|suffix] [--protection strict|smart|status-only|manual]
         [--progress-mode basic|stage|detailed] [--stall-minutes 0|5..1440]
  ui [--port 38425] [--no-open]             按需打开本地 Web 管理面板
  mcp                                       启动标准 MCP stdio 服务
  logs [--limit 30]                         查看最近改名与状态同步日志`);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
