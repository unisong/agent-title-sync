import {
  SUPPORTED_AGENTS,
  MIN_TITLE_CHARS,
  MAX_TITLE_CHARS,
  STYLE_OPTIONS,
  PREFIX_PRESETS,
  loadConfig,
  publicConfig,
  updateConfig,
  readEventLogs,
  saveAgyEndpoint,
} from './config.mjs';
import {
  listAllSessions,
  getSessionHistory,
  getDesktopSync,
  renameSession,
  lockSession,
  regenerateSingleSession,
  backfillSessions,
  getSyncHealth,
  reconcileCodex,
  restyleSessions,
  startReconciliation,
} from './engine.mjs';
import { getVerifiedHooksStatus, installAndVerifyHooks, uninstallHooks } from './hooks-installer.mjs';
import { testLlmConnection } from './llm.mjs';
import { pingEndpoint as pingAgy } from './adapters/antigravity.mjs';
import { launchUiDetached } from './web-ui.mjs';
import { PACKAGE_VERSION } from './version.mjs';
import { ATTENTION_TYPES } from './progress.mjs';

const SERVER_INFO = {
  name: 'agent-titles',
  version: PACKAGE_VERSION,
};

const TOOLS = [
  {
    name: 'title_status',
    description:
      '查看标题同步健康度、各客户端钩子和公开配置，可选测试摘要模型连通性、响应格式和主线保留情况。',
    inputSchema: {
      type: 'object',
      properties: {
        testLlm: { type: 'boolean', description: '是否同时实测摘要模型调用连通性（默认 false）' },
        includeLogs: { type: 'boolean', description: '是否附带最近 15 条改名事件日志（默认 false）' },
      },
    },
  },
  {
    name: 'title_list',
    description:
      '跨全部已接入本地 Agent（Claude Code / Codex / Antigravity / OpenCode / Cursor / Gemini CLI / DeepSeek Harness / WorkBuddy）列出最近的会话标题与任务状态（⏳进行中 / ⏸️待确认 / ✅已完成 / ❌异常 / untagged）。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          enum: ['all', ...SUPPORTED_AGENTS],
          description: '按指定 Agent 筛选，默认 all',
        },
        status: {
          type: 'string',
          enum: ['all', ...Object.keys(PREFIX_PRESETS.emoji), 'untagged'],
          description: '按任务状态筛选，默认 all',
        },
        attention: { type: 'string', enum: ['attention', ...ATTENTION_TYPES], description: '只看需要处理的会话，按原因精确筛选，优先于 status' },
        duplicates: { type: 'boolean', description: '只看同一工作目录内的同名会话，默认 false' },
        query: { type: 'string', description: '按标题关键词、目录路径或会话 ID 过滤' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回最大条数，默认 25' },
        offset: { type: 'integer', minimum: 0, description: '跳过的匹配条数，默认 0' },
        includeInternal: { type: 'boolean', description: '包含内部会话，默认 false' },
      },
    },
  },
  {
    name: 'title_history',
    description: '只读查看指定会话的标题历史、来源和锁定状态。恢复标题请在 Web 管理台确认。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      required: ['agent', 'sessionId'],
      additionalProperties: false,
      properties: {
        agent: { type: 'string', enum: SUPPORTED_AGENTS },
        sessionId: { type: 'string', minLength: 1 },
        variant: { type: 'string', description: 'WorkBuddy 系列客户端使用 title_list 返回的 variant' },
        beforeId: {
          oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string', pattern: '^legacy-[a-f0-9]{24}$' }],
          description: 'hasMore 为 true 时传入上一页最后一条记录的 id',
        },
      },
    },
  },
  {
    name: 'title_rename',
    description:
      '手动修改指定 Agent 会话的标题和/或状态前缀，或让摘要模型基于全历史重新生成标题。手动修改文字后默认锁定标题防止被自动覆盖（仍会自动切换状态图标）。',
    inputSchema: {
      type: 'object',
      required: ['agent', 'sessionId'],
      properties: {
        agent: { type: 'string', enum: SUPPORTED_AGENTS },
        sessionId: { type: 'string', description: '目标会话 ID' },
        title: { type: 'string', description: '新的核心标题；若只改状态可留空' },
        status: {
          type: 'string',
          enum: [...Object.keys(PREFIX_PRESETS.emoji), 'none'],
          description: '可选：强制切换状态前缀（none 表示去掉前缀）',
        },
        lock: { type: 'boolean', description: '是否锁定核心标题防止后续自动改写' },
        regenerate: { type: 'boolean', description: '设为 true 时忽略 title，直接调摘要模型基于全对话历史重新总结标题' },
      },
    },
  },
  {
    name: 'title_lock',
    description: '锁定或解锁会话标题。默认只锁定正文，完全锁定还可阻止自动切换状态标记。',
    inputSchema: {
      type: 'object',
      required: ['agent', 'sessionId', 'locked'],
      properties: {
        agent: { type: 'string', enum: SUPPORTED_AGENTS },
        sessionId: { type: 'string' },
        locked: { type: 'boolean' },
        fullyLocked: { type: 'boolean', description: '与 locked=true 配合，完全锁定正文和状态' },
      },
    },
  },
  {
    name: 'title_config',
    description:
      '读取或更新标题同步配置。传入 agent 时，标题长度、文风、状态标记和保护模式只覆盖该客户端，使用 inherit 可恢复继承。模型、语言与总开关全局生效。',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: '全局总开关' },
        ...Object.fromEntries(Object.entries(STYLE_OPTIONS).map(([field, values]) => [field, { type: 'string', enum: [...values, 'inherit'] }])),
        prefixes: {
          type: 'object', additionalProperties: false, description: '自定义状态标记，空串表示静默，配合 prefixStyle=custom 使用',
          properties: Object.fromEntries(Object.keys(PREFIX_PRESETS.emoji).map(key => [key, { type: 'string', maxLength: 24 }])),
        },
        language: { type: 'string', enum: ['zh-CN', 'ja', 'ko', 'en'], description: '目标标题语言，默认 zh-CN' },
        model: { type: 'string', description: '摘要模型 ID（支持任意 OpenAI 兼容轻量模型）' },
        baseUrl: { type: 'string', description: '摘要模型网关地址（如 Ollama / Magpie / OpenRouter / DeepSeek / OpenAI）' },
        llmEnabled: { type: 'boolean', description: '是否启用 LLM 总结' },
        maxTitleChars: { type: 'integer', minimum: MIN_TITLE_CHARS, maximum: MAX_TITLE_CHARS, description: '全局标题总字数上限，包含进度标记和空格' },
        stallMinutes: { type: 'integer', minimum: 0, maximum: 1440, description: '疑似停滞提醒，5–1440 分钟，0 关闭' },
        projectAliases: {
          type: 'array', maxItems: 100, description: '替换全局项目简称列表，传空数组可清空。支持项目名或绝对目录。',
          items: {
            type: 'object', required: ['project', 'alias'], additionalProperties: false,
            properties: {
              project: { type: 'string', minLength: 1, maxLength: 512 },
              alias: { type: 'string', minLength: 1, maxLength: 32 },
            },
          },
        },
        learnPreferences: { type: 'boolean', description: '在本地统计手动改名偏好，默认关闭，仅在用户同意时启用' },
        customInstruction: { type: 'string', description: '追加到标题总结的系统偏好' },
        agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '配合 agentEnabled/autoRename/statusPrefix 单独配置某个 Agent' },
        agentEnabled: { type: 'boolean' },
        autoRename: { type: 'boolean' },
        statusPrefix: { type: 'boolean' },
        desktopSync: { type: 'boolean', description: '仅 Codex 使用，控制桌面侧栏同步' },
        reconcile: { type: 'boolean', description: '仅 Codex 使用，控制自动核对状态' },
      },
    },
  },
  {
    name: 'title_hooks',
    description:
      '查看、安装/修复或彻底卸载本地 Agent 的生命周期 Hooks / 原生插件。只操作本工具专属条目。安装 Codex 钩子后，ok 表示配置写入成功，ready 表示钩子已受信任并启用，后续步骤见 detail。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['status', 'install', 'uninstall'] },
        agent: { type: 'string', enum: ['all', ...SUPPORTED_AGENTS], description: '默认 all' },
      },
    },
  },
  {
    name: 'title_backfill',
    description:
      '批量清洗标题（backfill）、更新旧版标题（outdated）、修复 Codex 遗漏状态（reconcile）或按样式重排（restyle）。默认只预览，确认后传 dryRun=false 写回。backfill 和 outdated 预览可能产生模型费用。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['all', ...SUPPORTED_AGENTS], description: '默认 all' },
        mode: { type: 'string', enum: ['backfill', 'outdated', 'reconcile', 'restyle'], description: '默认 backfill，outdated 只处理经核实的旧版标题' },
        limit: { type: 'integer', minimum: 0, maximum: 500, description: '单次最多处理条数（0 表示不限条数），默认 10' },
        dryRun: { type: 'boolean', description: 'true=仅预览不写入（默认），false=实际写入' },
        onlyNeedsFix: { type: 'boolean', description: '仅适用于 backfill，默认只处理需要修复或未标记状态的会话' },
        sessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：只清洗指定的 sessionId 列表',
        },
      },
    },
  },
  {
    name: 'title_open_ui',
    description: '按需在浏览器中打开本地 Web 管理控制台（无黑框后台启动，空闲自动退出，可随时在页面点「退出面板」关闭）。',
    inputSchema: {
      type: 'object',
      properties: {
        openBrowser: { type: 'boolean', description: '是否自动打开默认浏览器，默认 true' },
      },
    },
  },
];

async function executeTool(name, args = {}) {
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    saveAgyEndpoint(process.env.ANTIGRAVITY_LS_ADDRESS, process.env.ANTIGRAVITY_CSRF_TOKEN);
  }

  switch (name) {
    case 'title_status': {
      const config = loadConfig();
      const [hooks, agy, syncHealth] = await Promise.all([getVerifiedHooksStatus('all'), pingAgy(), getSyncHealth()]);
      const out = { config: publicConfig(config), hooks, antigravityRpc: agy, syncHealth };
      if (args.testLlm) out.llmTest = await testLlmConnection(config);
      if (args.includeLogs) out.recentLogs = readEventLogs(15);
      return out;
    }
    case 'title_list': {
      const sessions = await listAllSessions({
        agent: args.agent || 'all',
        status: args.status || 'all',
        attention: args.attention,
        duplicates: args.duplicates === true,
        query: args.query || '',
        limit: Number(args.limit || 25),
        offset: Number(args.offset || 0),
        includeInternal: args.includeInternal === true,
      });
      const desktopSync = args.agent === 'codex' && sessions.some(session => session.id === args.query)
        ? await getDesktopSync(args.query) : undefined;
      return { count: sessions.length, sessions, desktopSync };
    }
    case 'title_history': {
      if (Object.keys(args).some(field => !['agent', 'sessionId', 'variant', 'beforeId'].includes(field))) {
        throw new Error('title_history 仅供查询，恢复标题请在 Web 管理台确认');
      }
      return await getSessionHistory(args.agent, args.sessionId, { variant: args.variant, beforeId: args.beforeId });
    }
    case 'title_rename': {
      if (args.regenerate) {
        return await regenerateSingleSession(args.agent, args.sessionId, { apply: true });
      }
      return await renameSession(args.agent, args.sessionId, args.title || '', {
        status: args.status,
        lock: args.lock,
      });
    }
    case 'title_lock': {
      if (typeof args.locked !== 'boolean') throw new Error('locked 必须为布尔值');
      return await lockSession(args.agent, args.sessionId, args.locked, args.fullyLocked === true);
    }
    case 'title_config': {
      if (args.agent && !SUPPORTED_AGENTS.includes(args.agent)) throw new Error('无效的 Agent');
      const patch = {};
      if (args.enabled !== undefined) patch.enabled = Boolean(args.enabled);
      if (args.stallMinutes !== undefined) patch.stallMinutes = args.stallMinutes;
      if (args.projectAliases !== undefined) patch.projectAliases = args.projectAliases;
      if (args.learnPreferences !== undefined) patch.learnPreferences = args.learnPreferences;
      const options = {};
      for (const field of Object.keys(STYLE_OPTIONS)) {
        if (args[field] !== undefined) options[field] = args.agent && args[field] === 'inherit' ? null : args[field];
      }
      if (args.prefixes !== undefined) options.prefixes = args.prefixes;
      const llmPatch = {};
      if (args.language !== undefined) llmPatch.language = args.language;
      if (args.model !== undefined) llmPatch.model = args.model;
      if (args.baseUrl !== undefined) llmPatch.baseUrl = args.baseUrl;
      if (args.llmEnabled !== undefined) llmPatch.enabled = Boolean(args.llmEnabled);
      if (args.maxTitleChars !== undefined) llmPatch.maxTitleChars = Number(args.maxTitleChars);
      if (args.customInstruction !== undefined) llmPatch.customInstruction = String(args.customInstruction);
      if (Object.keys(llmPatch).length) patch.llm = llmPatch;
      if (args.agent) {
        if (args.agentEnabled !== undefined) options.enabled = Boolean(args.agentEnabled);
        if (args.autoRename !== undefined) options.autoRename = Boolean(args.autoRename);
        if (args.statusPrefix !== undefined) options.statusPrefix = Boolean(args.statusPrefix);
        if (args.agent === 'codex' && args.desktopSync !== undefined) options.desktopSync = Boolean(args.desktopSync);
        if (args.agent === 'codex' && args.reconcile !== undefined) options.reconcile = Boolean(args.reconcile);
        if (Object.keys(options).length) patch.agents = { [args.agent]: options };
      } else {
        Object.assign(patch, options);
      }
      if (!Object.keys(patch).length) return { config: publicConfig(loadConfig()) };
      return { updated: true, config: publicConfig(updateConfig(patch)) };
    }
    case 'title_hooks': {
      const ag = args.agent || 'all';
      if (args.action === 'install') return { action: 'install', result: await installAndVerifyHooks(ag) };
      if (args.action === 'uninstall') return { action: 'uninstall', result: uninstallHooks(ag) };
      return { action: 'status', hooks: await getVerifiedHooksStatus(ag) };
    }
    case 'title_backfill': {
      const { agent = 'all', mode = 'backfill', limit = 10, sessionIds } = args;
      if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('limit 必须为非负整数');
      if (sessionIds !== undefined && (!Array.isArray(sessionIds) || !sessionIds.length || sessionIds.some(id => typeof id !== 'string' || !id.trim()))) {
        throw new Error('sessionIds 需要一个或多个会话 ID');
      }
      const apply = args.dryRun === false;
      if (mode === 'reconcile') {
        if (!['all', 'codex'].includes(agent)) throw new Error('reconcile 仅支持 Codex');
        return await reconcileCodex({ apply, limit, sessionIds });
      }
      if (mode === 'restyle') return await restyleSessions({ agent, apply, limit, sessionIds });
      if (!['backfill', 'outdated'].includes(mode)) throw new Error('无效的批处理模式');
      return await backfillSessions({ agent, limit, dryRun: !apply, sessionIds,
        outdatedOnly: mode === 'outdated', onlyNeedsFix: mode === 'backfill' && args.onlyNeedsFix !== false });
    }
    case 'title_open_ui': {
      return await launchUiDetached({ openBrowser: args.openBrowser !== false });
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export function startMcpServer() {
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    saveAgyEndpoint(process.env.ANTIGRAVITY_LS_ADDRESS, process.env.ANTIGRAVITY_CSRF_TOKEN);
  }

  const stop = startReconciliation();
  process.stdin.once('close', stop);
  let framingMode = 'newline'; // auto-detects Content-Length if client uses LSP framing
  let buffer = Buffer.alloc(0);

  function sendMessage(msg) {
    const json = JSON.stringify(msg);
    if (framingMode === 'content-length') {
      const byteLen = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(json + '\n');
    }
  }

  async function handleRequest(req) {
    if (!req || typeof req !== 'object') return;
    const { id, method, params } = req;

    // Notifications have no id
    if (id === undefined || id === null) return;

    try {
      if (method === 'initialize') {
        const clientVersion = params?.protocolVersion || '2024-11-05';
        return sendMessage({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        });
      }
      if (method === 'ping') {
        return sendMessage({ jsonrpc: '2.0', id, result: {} });
      }
      if (method === 'tools/list') {
        return sendMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      }
      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const data = await executeTool(toolName, toolArgs);
          return sendMessage({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            },
          });
        } catch (err) {
          return sendMessage({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: String(err?.message || err) }],
            },
          });
        }
      }
      return sendMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      return sendMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: String(err?.message || err) },
      });
    }
  }

  function processBuffer() {
    while (buffer.length > 0) {
      // Check if Content-Length framed
      const headPreview = buffer.subarray(0, 32).toString('utf8');
      if (/^Content-Length:/i.test(headPreview)) {
        framingMode = 'content-length';
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const headerText = buffer.subarray(0, sepIdx).toString('utf8');
        const m = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          buffer = buffer.subarray(sepIdx + 4);
          continue;
        }
        const len = parseInt(m[1], 10);
        const total = sepIdx + 4 + len;
        if (buffer.length < total) return;
        const bodyStr = buffer.subarray(sepIdx + 4, total).toString('utf8');
        buffer = buffer.subarray(total);
        try { void handleRequest(JSON.parse(bodyStr)); } catch {}
        continue;
      }

      // Newline-delimited JSON
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (!line) continue;
      try { void handleRequest(JSON.parse(line)); } catch {}
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    processBuffer();
  });
  process.stdin.resume();
}
