import {
  SUPPORTED_AGENTS,
  loadConfig,
  updateConfig,
  readEventLogs,
  saveAgyEndpoint,
} from './config.mjs';
import {
  listAllSessions,
  getDesktopSync,
  renameSession,
  lockSession,
  regenerateSingleSession,
  backfillSessions,
} from './engine.mjs';
import { getVerifiedHooksStatus, installHooks, uninstallHooks } from './hooks-installer.mjs';
import { testLlmConnection } from './llm.mjs';
import { pingEndpoint as pingAgy } from './adapters/antigravity.mjs';
import { launchUiDetached } from './web-ui.mjs';

const SERVER_INFO = {
  name: 'agent-titles',
  version: '1.0.0',
};

const TOOLS = [
  {
    name: 'title_status',
    description:
      '查看多 Agent 标题同步工具的整体状态，包括总开关、当前摘要模型配置、8 个主流内置 Agent（Claude Code / OpenAI Codex / Antigravity / OpenCode / Cursor / Gemini CLI / DeepSeek Harness / WorkBuddy）的 Hook 挂载健康度，以及可选测试摘要模型连通性。',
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
          enum: ['all', 'running', 'waiting', 'done', 'error', 'untagged'],
          description: '按任务状态筛选，默认 all',
        },
        query: { type: 'string', description: '按标题关键词、目录路径或会话 ID 过滤' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回最大条数，默认 25' },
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
          enum: ['running', 'waiting', 'done', 'error', 'none'],
          description: '可选：强制切换状态前缀（none 表示去掉前缀）',
        },
        lock: { type: 'boolean', description: '是否锁定核心标题防止后续自动改写' },
        regenerate: { type: 'boolean', description: '设为 true 时忽略 title，直接调摘要模型基于全对话历史重新总结标题' },
      },
    },
  },
  {
    name: 'title_lock',
    description: '锁定或解锁某个会话的核心标题文字。锁定后，钩子只会自动切换最前面的状态 Emoji，绝不覆盖你自定义的标题文字。',
    inputSchema: {
      type: 'object',
      required: ['agent', 'sessionId', 'locked'],
      properties: {
        agent: { type: 'string', enum: SUPPORTED_AGENTS },
        sessionId: { type: 'string' },
        locked: { type: 'boolean' },
      },
    },
  },
  {
    name: 'title_config',
    description:
      '读取或更新全局配置（修改后所有 Agent Hook 立即生效，无需重启）。支持启停总开关、分 Agent 开关、切换前缀风格（emoji/bracket）、切换目标语言（zh-CN/ja/ko/en）、修改 OpenAI 兼容摘要网关与模型及额外提示词。',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: '全局总开关' },
        prefixStyle: { type: 'string', enum: ['emoji', 'bracket'], description: '状态前缀风格' },
        language: { type: 'string', enum: ['zh-CN', 'ja', 'ko', 'en'], description: '目标标题语言，默认 zh-CN' },
        model: { type: 'string', description: '摘要模型 ID（支持任意 OpenAI 兼容轻量模型）' },
        baseUrl: { type: 'string', description: '摘要模型网关地址（如 Ollama / Magpie / OpenRouter / DeepSeek / OpenAI）' },
        llmEnabled: { type: 'boolean', description: '是否启用 LLM 总结' },
        maxTitleChars: { type: 'integer', minimum: 8, maximum: 40, description: '标题最大视觉字符宽度' },
        customInstruction: { type: 'string', description: '追加到标题总结的系统偏好' },
        agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '配合 agentEnabled/autoRename/statusPrefix 单独配置某个 Agent' },
        agentEnabled: { type: 'boolean' },
        autoRename: { type: 'boolean' },
        statusPrefix: { type: 'boolean' },
      },
    },
  },
  {
    name: 'title_hooks',
    description:
      '查看、安装/修复或彻底卸载本地 Agent 的生命周期 Hooks / 原生插件。只操作本工具专属条目，绝不改动其他第三方钩子或配置。',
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
      '批量清洗历史会话的英文或未标记状态标题。默认 dryRun=true 先返回新旧标题对照预览，用户确认后传 dryRun=false 实际写回。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['all', ...SUPPORTED_AGENTS], description: '默认 all' },
        limit: { type: 'integer', minimum: 0, maximum: 500, description: '单次最多处理条数（0 表示不限条数），默认 10' },
        dryRun: { type: 'boolean', description: 'true=仅预览不写入（默认），false=实际写入' },
        onlyNeedsFix: { type: 'boolean', description: 'true=仅处理英文/偏题/未标记状态的会话（默认）' },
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
      const [hooks, agy] = await Promise.all([getVerifiedHooksStatus('all'), pingAgy()]);
      const out = { config, hooks, antigravityRpc: agy };
      if (args.testLlm) out.llmTest = await testLlmConnection(config);
      if (args.includeLogs) out.recentLogs = readEventLogs(15);
      return out;
    }
    case 'title_list': {
      const sessions = await listAllSessions({
        agent: args.agent || 'all',
        status: args.status || 'all',
        query: args.query || '',
        limit: Number(args.limit || 25),
      });
      const desktopSync = args.agent === 'codex' && sessions.some(session => session.id === args.query)
        ? await getDesktopSync(args.query) : undefined;
      return { count: sessions.length, sessions, desktopSync };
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
      return await lockSession(args.agent, args.sessionId, Boolean(args.locked));
    }
    case 'title_config': {
      const hasUpdates = Object.keys(args || {}).length > 0;
      if (!hasUpdates) return { config: loadConfig() };
      const patch = {};
      if (args.enabled !== undefined) patch.enabled = Boolean(args.enabled);
      if (args.prefixStyle) patch.prefixStyle = args.prefixStyle;
      const llmPatch = {};
      if (args.language !== undefined) llmPatch.language = args.language;
      if (args.model !== undefined) llmPatch.model = args.model;
      if (args.baseUrl !== undefined) llmPatch.baseUrl = args.baseUrl;
      if (args.llmEnabled !== undefined) llmPatch.enabled = Boolean(args.llmEnabled);
      if (args.maxTitleChars !== undefined) llmPatch.maxTitleChars = Number(args.maxTitleChars);
      if (args.customInstruction !== undefined) llmPatch.customInstruction = String(args.customInstruction);
      if (Object.keys(llmPatch).length) patch.llm = llmPatch;
      if (args.agent) {
        const agPatch = {};
        if (args.agentEnabled !== undefined) agPatch.enabled = Boolean(args.agentEnabled);
        if (args.autoRename !== undefined) agPatch.autoRename = Boolean(args.autoRename);
        if (args.statusPrefix !== undefined) agPatch.statusPrefix = Boolean(args.statusPrefix);
        if (Object.keys(agPatch).length) patch.agents = { [args.agent]: agPatch };
      }
      return { updated: true, config: updateConfig(patch) };
    }
    case 'title_hooks': {
      const ag = args.agent || 'all';
      if (args.action === 'install') return { action: 'install', result: installHooks(ag) };
      if (args.action === 'uninstall') return { action: 'uninstall', result: uninstallHooks(ag) };
      return { action: 'status', hooks: await getVerifiedHooksStatus(ag) };
    }
    case 'title_backfill': {
      return await backfillSessions({
        agent: args.agent || 'all',
        limit: args.limit !== undefined ? Number(args.limit) : 10,
        dryRun: args.dryRun !== false,
        onlyNeedsFix: args.onlyNeedsFix !== false,
        sessionIds: args.sessionIds,
      });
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
