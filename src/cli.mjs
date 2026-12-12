import {
  SUPPORTED_AGENTS,
  AGENT_LABELS,
  loadConfig,
  updateConfig,
  readEventLogs,
  appendEventLog,
  saveAgyEndpoint,
} from './config.mjs';
import {
  handleHookEvent,
  runAsyncWorker,
  listAllSessions,
  renameSession,
  lockSession,
  backfillSessions,
  restoreSnapshot,
  ensureRunnerShim,
} from './engine.mjs';
import { getVerifiedHooksStatus, installHooks, uninstallHooks } from './hooks-installer.mjs';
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
  const hooks = await getVerifiedHooksStatus('all');
  const detectedAgents = Object.values(hooks).filter((h) => h.status !== 'unavailable');

  const patch = {};
  const llmPatch = {};
  if (flags['base-url']) llmPatch.baseUrl = flags['base-url'];
  else if (!loadConfig().llm?.baseUrl && gateways.length > 0) llmPatch.baseUrl = gateways[0].baseUrl;
  if (flags.model) llmPatch.model = flags.model;
  if (flags['api-key']) llmPatch.apiKey = flags['api-key'];
  if (flags.lang) llmPatch.language = flags.lang;
  if (Object.keys(llmPatch).length) patch.llm = llmPatch;
  if (flags.style) patch.prefixStyle = flags.style;

  const cfg = Object.keys(patch).length ? updateConfig(patch) : loadConfig();
  let installResult = null;
  if (flags['install-hooks']) {
    installResult = installHooks(typeof flags['install-hooks'] === 'string' ? flags['install-hooks'] : 'all');
  }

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
    const { url } = await startWebUi({ port: flags.port, openBrowser });
    if (!openBrowser || process.stdout.isTTY) {
      console.log(`Agent Title Sync Web UI listening on ${url}`);
    }
    return;
  }

  if (cmd === 'status') {
    const cfg = loadConfig();
    const [hooks, agy] = await Promise.all([getVerifiedHooksStatus('all'), pingAgy()]);
    const out = { config: cfg, hooks, antigravityRpc: agy };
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
    if (action === 'install') console.log(JSON.stringify(installHooks(agent), null, 2));
    else if (action === 'uninstall') console.log(JSON.stringify(uninstallHooks(agent), null, 2));
    else console.log(JSON.stringify(await getVerifiedHooksStatus(agent), null, 2));
    return;
  }

  if (cmd === 'list') {
    const list = await listAllSessions({
      agent: flags.agent || pos[0] || 'all',
      status: flags.status || 'all',
      query: flags.query || '',
      limit: Number(flags.limit || 20),
    });
    console.log(JSON.stringify(list, null, 2));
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
    console.log(JSON.stringify(await lockSession(agent, sessionId, val !== 'false'), null, 2));
    return;
  }

  if (cmd === 'backfill') {
    const res = await backfillSessions({
      agent: flags.agent || pos[0] || 'all',
      limit: flags.limit !== undefined ? Number(flags.limit) : flags.all ? 0 : 10,
      dryRun: !flags.apply,
      onlyNeedsFix: flags.all ? false : true,
      concurrency: Number(flags.concurrency || 6),
      onProgress: (p) => process.stderr.write(`[${p.stage}] ${p.done}/${p.total}\n`),
    });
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
    if (flags.model || flags['base-url'] || flags.lang || flags.style || flags.enabled !== undefined) {
      const patch = {};
      const llmPatch = {};
      if (flags.model) llmPatch.model = flags.model;
      if (flags['base-url']) llmPatch.baseUrl = flags['base-url'];
      if (flags.lang) llmPatch.language = flags.lang;
      if (Object.keys(llmPatch).length) patch.llm = llmPatch;
      if (flags.style) patch.prefixStyle = flags.style;
      if (flags.enabled !== undefined) patch.enabled = flags.enabled !== 'false';
      console.log(JSON.stringify(updateConfig(patch), null, 2));
    } else {
      console.log(JSON.stringify(loadConfig(), null, 2));
    }
    return;
  }

  if (cmd === 'logs') {
    console.log(JSON.stringify(readEventLogs(Number(flags.limit || 30)), null, 2));
    return;
  }

  console.log(`agent-title-sync — 多 Agent 统一母语标题与任务状态管理引擎
内置支持 Agent (${SUPPORTED_AGENTS.length}): ${SUPPORTED_AGENTS.map((a) => `${a} (${AGENT_LABELS[a]})`).join(', ')}

用法:
  init [--base-url URL] [--model ID] [--lang zh-CN|ja|ko|en] [--install-hooks]
                                            探测本地网关与已装 Agent 并输出 MCP 配置
  status [--test-llm]                       查看全局状态、各 Agent 钩子健康度与连通性
  test-llm                                  测试摘要模型连通性与防跑偏效果
  hooks <status|install|uninstall> [agent]  安全查看/挂载/卸载钩子（不触碰其他已有钩子）
  list [--agent <ag>] [--status <st>] [--limit N]
  rename <agent> <id> <title> [--status running|waiting|done|error|none]
  lock <agent> <id> <true|false>            锁定/解锁核心标题文字（状态 Emoji 仍自动切换）
  backfill [--agent <ag>] [--limit N] [--all] [--apply]
                                            预览或批量清洗历史标题（写回前自动生成回滚快照）
  restore <snapshot.json>                   从快照一键还原历史旧标题
  config [--base-url URL] [--model ID] [--lang zh-CN] [--style emoji|bracket]
  ui [--port 38425] [--no-open]             按需打开本地 Web 管理面板
  mcp                                       启动标准 MCP stdio 服务
  logs [--limit 30]                         查看最近改名与状态同步日志`);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
