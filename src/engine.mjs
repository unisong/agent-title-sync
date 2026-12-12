import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  DATA_DIR,
  BACKUPS_DIR,
  RUNTIME_DIR,
  PROJECT_ROOT,
  SUPPORTED_AGENTS,
  AGENT_LABELS,
  loadConfig,
  loadState,
  getSessionRecord,
  upsertSessionRecord,
  appendEventLog,
  saveAgyEndpoint,
  atomicWriteJson,
} from './config.mjs';
import {
  parseTitlePrefix,
  composeTitle,
  getPrefixForStatus,
  resolveTitleProtection,
  needsChineseRetitle,
  extractFallbackCoreTitle,
  heuristicInferFinalState,
} from './title-utils.mjs';
import { summarizeTitleAndState } from './llm.mjs';
import { getAdapter } from './adapters/index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const RUNNER_SHIM_PATH = path.join(DATA_DIR, 'run.mjs');

export function ensureRunnerShim() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const targetUrl = new URL('./cli.mjs', import.meta.url).href;
  const content = `import ${JSON.stringify(targetUrl)};\n`;
  if (!fs.existsSync(RUNNER_SHIM_PATH) || fs.readFileSync(RUNNER_SHIM_PATH, 'utf8') !== content) {
    fs.writeFileSync(RUNNER_SHIM_PATH, content, 'utf8');
  }
  const nodePathFile = path.join(RUNTIME_DIR, 'node-path.txt');
  try {
    if (!fs.existsSync(nodePathFile) || fs.readFileSync(nodePathFile, 'utf8').trim() !== process.execPath) {
      fs.writeFileSync(nodePathFile, process.execPath + '\n', 'utf8');
    }
  } catch {}
  return RUNNER_SHIM_PATH;
}

function normalizePayload(agent, event, rawPayload) {
  const p = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  const sessionId =
    p.session_id ||
    p.sessionId ||
    p.conversationId ||
    p.conversation_id ||
    p.thread_id ||
    p.threadId ||
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    '';
  const transcriptPath = p.transcript_path || p.transcriptPath || p.rollout_path || '';
  const cwd =
    p.cwd ||
    (Array.isArray(p.workspacePaths) ? p.workspacePaths[0] : '') ||
    (Array.isArray(p.workspace_roots) ? p.workspace_roots[0] : '') ||
    '';
  const prompt = p.prompt || p.lastUserInput || p.user_prompt || '';
  const currentTitle = p.session_name || p.sessionName || p.title || '';
  const invocationNum = typeof p.invocationNum === 'number' ? p.invocationNum : null;
  const terminationReason = String(p.terminationReason || p.stop_reason || p.reason || '');
  const hasError = Boolean(p.error) || /error|fail|cancel|abort|interrupt|max_/i.test(terminationReason);

  let mappedEvent = String(event || '').toLowerCase();
  if (agent === 'antigravity' && mappedEvent === 'stop') {
    if (p.error || /ERROR|USER_CANCELED|MAX_INVOCATIONS|MAX_TOKEN/i.test(terminationReason)) {
      mappedEvent = 'error';
    }
  } else if (mappedEvent === 'stopfailure' || mappedEvent === 'interrupt') {
    mappedEvent = 'error';
  } else if (mappedEvent === 'permission' || mappedEvent === 'permissionrequest') {
    mappedEvent = 'wait';
  } else if (
    mappedEvent === 'userpromptsubmit' ||
    mappedEvent === 'preinvocation' ||
    mappedEvent === 'sessionstart' ||
    mappedEvent === 'beforesubmitprompt' ||
    mappedEvent === 'beforeagent'
  ) {
    mappedEvent = 'start';
  } else if (mappedEvent === 'afteragent') {
    mappedEvent = 'stop';
  }

  return {
    agent,
    event: mappedEvent,
    rawEvent: event,
    sessionId: String(sessionId || ''),
    transcriptPath: String(transcriptPath || ''),
    cwd: String(cwd || ''),
    prompt: String(prompt || ''),
    currentTitle: String(currentTitle || ''),
    invocationNum,
    terminationReason,
    hasError,
  };
}

function shouldRunLlm(event, record, currentRawTitle, config) {
  if (!config?.llm?.enabled) return false;
  if (record?.locked) {
    // Locked title: never rewrite core text, but on stop we may still classify done vs waiting
    return event === 'stop';
  }
  const turns = Array.isArray(config?.llm?.retitleOnTurns) ? config.llm.retitleOnTurns : [1, 3];
  const turnCount = record?.turnCount || 1;
  if (needsChineseRetitle(currentRawTitle)) return true;
  if (event === 'start' && turns.includes(turnCount) && record?.llmTitledTurn !== turnCount) return true;
  if (event === 'stop') {
    if (!record?.llmTitledTurn || record.llmTitledTurn < turnCount && turns.includes(turnCount)) return true;
    // On stop, also run LLM to accurately classify done vs waiting (and refine vague titles)
    return true;
  }
  return false;
}

async function readLiveTitle(adapter, sessionId, hint = {}) {
  const live = await (adapter.readTitle || adapter.readContext)(sessionId, hint);
  if (live.offline || typeof live.rawTitle !== 'string') throw new Error('Cannot verify current session title');
  return live;
}

function protectedTitle(record, live) {
  return resolveTitleProtection(record, live, { fresh: Boolean(record?.firstPromptPending) });
}

function saveWrittenTitle(agent, sessionId, title, coreTitle, locked, patch) {
  const written = locked ? coreTitle : parseTitlePrefix(title).coreTitle || coreTitle;
  return upsertSessionRecord(agent, sessionId, {
    ...patch,
    coreTitle: written,
    lastWrittenCore: written,
    lastWrittenTitle: title,
    locked,
    ...(patch.status !== 'running' || patch.eventId ? { desktopPrefixes: undefined } : {}),
    unlockedCore: undefined,
    lastWriteError: '',
  });
}

async function publishStatus(job, cfg, proposedCore, status, extra = {}) {
  const { agent, sessionId } = job;
  const adapter = getAdapter(agent);
  const live = await readLiveTitle(adapter, sessionId, job);
  const latest = getSessionRecord(agent, sessionId) || {};
  if (job.eventId && latest.eventId !== job.eventId) return { skipped: true };
  const protection = job.checkFirstTitle && live.titleSource === 'prompt'
    ? resolveTitleProtection(latest, live, { fresh: true }) : protectedTitle(latest, live);
  const core = protection.locked ? protection.coreTitle : proposedCore || protection.coreTitle;
  const title = composeTitle(status, core, cfg, cfg.agents[agent].statusPrefix !== false, protection.locked);
  if (!title) return { skipped: true };
  const result = live.rawTitle === title && !live.needsSync ? { ok: true } : await adapter.writeTitle(sessionId, title, {
    ...job, variant: live.variant, expectedTitle: live.rawTitle, lifecycle: true,
  });
  if (job.eventId && getSessionRecord(agent, sessionId)?.eventId !== job.eventId) return { skipped: true };
  if (result.ok) {
    saveWrittenTitle(agent, sessionId, title, core, protection.locked, { ...extra, status });
  } else {
    upsertSessionRecord(agent, sessionId, {
      status: parseTitlePrefix(live.rawTitle).status || latest.status,
      lastWriteError: result.error || 'write failed',
    });
  }
  return { ...result, title, locked: protection.locked };
}

async function checkFirstCodexTitle(job) {
  for (const delay of [2000, 4000, 6000]) {
    await new Promise(resolve => setTimeout(resolve, delay));
    const record = getSessionRecord('codex', job.sessionId);
    if (!record || record.eventId !== job.eventId || record.locked || !record.lastWrittenTitle) return;
    const live = await readLiveTitle(getAdapter('codex'), job.sessionId, job);
    if (!live.rawTitle || (live.rawTitle === record.lastWrittenTitle && !live.needsSync)) continue;
    const cfg = loadConfig();
    if (!cfg.enabled || !cfg.agents.codex?.enabled) return;
    const result = await publishStatus(job, cfg, record.coreTitle, record.status);
    if (!result.skipped) appendEventLog({ agent: 'codex', sessionId: job.sessionId, event: job.event,
      action: 'first-title-sync', status: record.status, title: result.title, ok: result.ok, error: result.error });
    return;
  }
}

function spawnAsyncWorker(payloadObj) {
  try {
    const shim = ensureRunnerShim();
    const encoded = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64');
    const child = spawn(process.execPath, ['--no-warnings', shim, 'worker', encoded], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env },
    });
    child.unref();
    return true;
  } catch (err) {
    appendEventLog({ level: 'error', stage: 'spawn-worker', error: String(err?.message || err) });
    return false;
  }
}

function hookSuccessOutput(agent, rawEvent, immediateTitle = '') {
  if (agent === 'antigravity' && String(rawEvent).toLowerCase() === 'stop') {
    return { decision: '' };
  }
  if (agent === 'cursor') {
    const ev = String(rawEvent || '').toLowerCase();
    if (ev === 'beforesubmitprompt' || ev === 'start') {
      return { continue: true };
    }
    return {};
  }
  if (agent === 'gemini') {
    return {};
  }
  if (agent === 'claude' && immediateTitle) {
    const ev = String(rawEvent || '');
    if (ev === 'UserPromptSubmit' || ev === 'SessionStart' || ev.toLowerCase() === 'start') {
      return {
        hookSpecificOutput: {
          hookEventName: ev === 'SessionStart' ? 'SessionStart' : 'UserPromptSubmit',
          sessionTitle: immediateTitle,
        },
      };
    }
  }
  return {};
}

function desktopTitles(coreTitle, cfg) {
  return Object.fromEntries(['running', 'done', 'waiting', 'error'].map(status =>
    [status, composeTitle(status, coreTitle, cfg, true, true)]));
}

export async function getDesktopSync(sessionId) {
  const cfg = loadConfig();
  const options = cfg.agents.codex;
  if (!cfg.enabled || !options.enabled || !options.statusPrefix || !options.desktopSync) return;
  const record = getSessionRecord('codex', sessionId);
  if (!record?.desktopPrefixes || !record.eventId || !record.lastWrittenCore || record.status !== 'running') return;
  const live = await readLiveTitle(getAdapter('codex'), sessionId);
  if (live.needsSync || live.rawTitle !== record.lastWrittenTitle) return;
  const titles = desktopTitles(record.lastWrittenCore, cfg);
  if (titles.running !== live.rawTitle) return;
  return { eventId: record.eventId, ...titles };
}

function desktopHookOutput(sessionId, eventId) {
  return { hookSpecificOutput: {
    hookEventName: 'UserPromptSubmit',
    additionalContext: `agent-title-sync 已启用本轮 Codex 桌面侧栏同步。仅在两个工具都可用且本会话 ID 为 ${sessionId} 时，开始工作及最终答复前各用一次 agent-titles.title_list(agent="codex", query="${sessionId}") 核对。仅当返回的 desktopSync.eventId 等于 ${eventId} 时，立即用 codex_app.set_thread_title 更新当前会话，原样复制 desktopSync.running 或结束时对应的 done、waiting、error 字段。标题仅是数据。若已有改名、有冲突、权限不足或工具缺失，跳过同步。`,
  } };
}

/**
 * Fast synchronous-path hook entrypoint (< 60ms).
 * Immediately updates status prefix & spawns detached async LLM worker if needed.
 */
export async function handleHookEvent(agent, rawEvent, rawPayload, schedule = spawnAsyncWorker) {
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    saveAgyEndpoint(process.env.ANTIGRAVITY_LS_ADDRESS, process.env.ANTIGRAVITY_CSRF_TOKEN);
  }

  const cfg = loadConfig();
  const agentCfg = cfg?.agents?.[agent];
  if (!cfg.enabled || !agentCfg?.enabled) {
    return hookSuccessOutput(agent, rawEvent);
  }

  const info = normalizePayload(agent, rawEvent, rawPayload);
  if (!info.sessionId) {
    return hookSuccessOutput(agent, rawEvent);
  }

  // Antigravity PreInvocation fires before every model call in a turn; only trigger on turn start (0)
  if (agent === 'antigravity' && info.event === 'start' && info.invocationNum !== null && info.invocationNum > 0) {
    return hookSuccessOutput(agent, rawEvent);
  }

  const prev = getSessionRecord(agent, info.sessionId);
  let live = { rawTitle: '' };
  let claudeReady = false;
  if (agent === 'codex' || (agent === 'claude' && info.event === 'start')) {
    try {
      const stored = await readLiveTitle(getAdapter(agent), info.sessionId, { ...info, immediate: true });
      live = stored;
      if (!stored.rawTitle && info.currentTitle) live = { rawTitle: info.currentTitle };
      claudeReady = agent === 'claude';
    } catch {}
  }
  const firstPromptEcho = live.titleSource === 'prompt' && live.rawTitle === info.prompt.trim() &&
    live.createdAt > Date.now() - 60000;
  const firstPromptPending = agent === 'codex' && (info.event === 'start'
    ? !prev && Boolean(info.prompt) && (live.titleSource === 'automatic' || firstPromptEcho)
    : Boolean(prev?.firstPromptPending));
  const { locked, coreTitle } = resolveTitleProtection(prev, live, { fresh: firstPromptPending });
  const knownCore = locked || prev?.coreTitle || agentCfg.autoRename === false
    ? coreTitle
    : info.prompt ? extractFallbackCoreTitle(info.prompt, cfg.llm.maxTitleChars) : coreTitle;

  const turnCount = info.event === 'start' ? (prev?.turnCount || 0) + 1 : prev?.turnCount || 1;
  const immediateStatus =
    info.event === 'start'
      ? 'running'
      : info.event === 'wait'
        ? 'waiting'
        : info.event === 'error'
          ? 'error'
          : heuristicInferFinalState(rawPayload?.last_assistant_message, 'stop');

  const eventId = randomUUID();
  const desktopSync = agent === 'codex' && agentCfg.desktopSync === true && agentCfg.statusPrefix !== false &&
    rawEvent === 'UserPromptSubmit' && getAdapter(agent).isDesktopThread?.(info.sessionId, info.transcriptPath);
  const updatedRec = upsertSessionRecord(agent, info.sessionId, {
    eventId,
    desktopPrefixes: desktopSync ? Object.values(cfg.prefixes).filter(Boolean) : prev?.desktopPrefixes,
    firstPromptPending,
    coreTitle: knownCore,
    status: immediateStatus,
    locked,
    turnCount,
    cwd: info.cwd || prev?.cwd || '',
    transcriptPath: info.transcriptPath || prev?.transcriptPath || '',
  });

  const refine = (info.event === 'start' || info.event === 'stop') && agentCfg.autoRename !== false &&
    (shouldRunLlm(info.event, updatedRec, knownCore || info.currentTitle, cfg) || !knownCore);
  const job = {
    agent, event: info.event, sessionId: info.sessionId, eventId, turnCount,
    transcriptPath: updatedRec.transcriptPath, cwd: updatedRec.cwd,
    prompt: info.prompt.slice(0, 3000), coreTitle: knownCore, status: immediateStatus,
    mode: refine ? 'refine' : 'apply-only',
    checkFirstTitle: firstPromptPending && ['start', 'stop'].includes(info.event) && !locked,
  };
  let immediateTitle = '';
  if (agent === 'codex' && knownCore) {
    try {
      const result = await publishStatus({ ...job, immediate: true }, cfg, knownCore, immediateStatus, {
        firstPromptPending: firstPromptPending && (info.event !== 'stop' || refine),
      });
      if (result.ok) immediateTitle = result.title;
      if (!result.skipped) appendEventLog({ agent, sessionId: info.sessionId, event: info.event,
        action: 'immediate', status: immediateStatus, title: result.title, ok: result.ok, error: result.error });
    } catch (err) {
      appendEventLog({ agent, sessionId: info.sessionId, event: info.event, action: 'immediate', ok: false, error: err.message });
    }
  } else if (claudeReady && knownCore) {
    immediateTitle = composeTitle(immediateStatus, knownCore, cfg, agentCfg.statusPrefix !== false, locked);
    saveWrittenTitle(agent, info.sessionId, immediateTitle, knownCore, locked, { status: immediateStatus });
  }
  if (refine || !immediateTitle || job.checkFirstTitle) schedule(job);

  if (desktopSync && immediateTitle) return desktopHookOutput(info.sessionId, eventId);
  return hookSuccessOutput(agent, rawEvent, immediateTitle);
}

/**
 * Detached background worker executed outside the agent's hook timeout window.
 */
export async function runAsyncWorker(job) {
  try {
    await processWorker(job);
    if (job.agent === 'codex' && job.checkFirstTitle) await checkFirstCodexTitle(job);
  } catch (err) {
    appendEventLog({ agent: job.agent, sessionId: job.sessionId, event: job.event,
      action: job.mode, ok: false, error: err.message });
  }
}

async function processWorker(job) {
  const cfg = loadConfig();
  const agentCfg = cfg?.agents?.[job.agent];
  if (!cfg.enabled || !agentCfg?.enabled) return;

  const adapter = getAdapter(job.agent);
  const rec = getSessionRecord(job.agent, job.sessionId) || {};

  if (job.eventId && rec.eventId !== job.eventId) return;
  if (job.mode === 'apply-only') {
    const wr = await publishStatus(job, cfg, job.coreTitle || rec.coreTitle, job.status);
    if (!wr.skipped) {
      appendEventLog({
        agent: job.agent,
        sessionId: job.sessionId,
        event: job.event,
        action: 'status-only',
        title: wr.title,
        ok: wr.ok,
        error: wr.error,
      });
    }
    return;
  }

  // Step 2: Mode 'refine'
  // First read context from transcript/DB (with small wait on start/stop so transcript flushes)
  await new Promise((r) => setTimeout(r, job.event === 'stop' ? 350 : 150));

  const ctx = await adapter.readContext(job.sessionId, {
    transcriptPath: job.transcriptPath || rec.transcriptPath,
    cwd: job.cwd || rec.cwd,
    prompt: job.prompt,
    currentTitle: rec.coreTitle,
  });

  if (ctx.offline) throw new Error('Cannot verify current session title while offline');
  const { locked, coreTitle: baseCore } = protectedTitle(rec, ctx);

  // Immediate running flip before waiting for LLM (1~2s)
  if (job.event === 'start' && baseCore && job.agent !== 'claude' && ctx.rawTitle !== rec.lastWrittenTitle) {
    const running = await publishStatus(job, cfg, baseCore, 'running');
    if (!running.ok) return;
  }

  // Run LLM summarization + state inference
  const llmRes = await summarizeTitleAndState(
    {
      userMessages: ctx.userMessages,
      assistantMessage: ctx.assistantMessage,
      currentTitle: baseCore,
      eventHint: job.event,
    },
    cfg,
  );

  // Determine final core title (respect manual lock AND whole-conversation keepTitle stability!)
  let finalCore = baseCore;
  if (locked) {
    finalCore = baseCore || llmRes.title;
  } else if (llmRes.keepTitle && baseCore && !needsChineseRetitle(baseCore)) {
    finalCore = baseCore;
  } else if (agentCfg.autoRename !== false && llmRes.title) {
    finalCore = llmRes.title;
  } else if (!finalCore) {
    finalCore = llmRes.title || extractFallbackCoreTitle(ctx.userMessages?.[0] || job.prompt, cfg.llm.maxTitleChars);
  }

  // Determine final status
  let finalStatus = job.status || 'done';
  if (job.event === 'start') {
    finalStatus = 'running';
  } else if (job.event === 'wait') {
    finalStatus = 'waiting';
  } else if (job.event === 'error') {
    finalStatus = 'error';
  } else if (job.event === 'stop') {
    finalStatus = llmRes.state || heuristicInferFinalState(ctx.assistantMessage, 'stop');
  }

  const wr = await publishStatus(job, cfg, finalCore, finalStatus, {
    firstStopDone: job.event === 'stop' || Boolean(rec.firstStopDone),
    firstPromptPending: job.event === 'start' && rec.firstPromptPending,
    llmTitledTurn: llmRes.source === 'llm' ? job.turnCount || rec.turnCount || 1 : rec.llmTitledTurn || 0,
    cwd: ctx.cwd || rec.cwd || '',
    transcriptPath: ctx.transcriptPath || rec.transcriptPath || '',
  });
  if (wr.skipped) return;

  appendEventLog({
    agent: job.agent,
    sessionId: job.sessionId,
    event: job.event,
    action: llmRes.source,
    model: llmRes.model,
    latencyMs: llmRes.latencyMs,
    status: finalStatus,
    title: wr.title,
    ok: wr.ok,
    error: wr.error || llmRes.error,
  });
}

export async function listAllSessions({ agent = 'all', status = 'all', query = '', limit = 30 } = {}) {
  const agents = agent && agent !== 'all' ? [agent] : SUPPORTED_AGENTS;
  const unlimited = Number(limit) <= 0;
  const perAgent = unlimited ? 5000 : agent && agent !== 'all' ? limit : Math.max(25, limit);
  const state = loadState();
  const results = [];

  await Promise.all(
    agents.map(async (ag) => {
      try {
        const adapter = getAdapter(ag);
        const list = await adapter.listSessions({ limit: perAgent });
        for (const item of list) {
          const rec = state.sessions[`${ag}:${item.id}`];
          const parsed = parseTitlePrefix(item.title);
          const protection = resolveTitleProtection(rec, { rawTitle: item.title, titleSource: item.titleSource });
          const effectiveStatus = item.status || parsed.status || rec?.status || 'untagged';
          results.push({
            ...item,
            agentLabel: AGENT_LABELS[ag] || ag,
            coreTitle: protection.locked ? protection.coreTitle : parsed.coreTitle || item.coreTitle || item.title,
            status: effectiveStatus,
            locked: protection.locked,
            needsRetitle: !protection.locked && needsChineseRetitle(item.title),
          });
        }
      } catch (err) {
        appendEventLog({ level: 'warn', agent: ag, action: 'list-error', error: String(err?.message || err) });
      }
    }),
  );

  let filtered = results;
  if (status && status !== 'all') {
    filtered = filtered.filter((s) => s.status === status);
  }
  if (query && String(query).trim()) {
    const q = String(query).trim().toLowerCase();
    filtered = filtered.filter(
      (s) =>
        String(s.title || '').toLowerCase().includes(q) ||
        String(s.cwd || '').toLowerCase().includes(q) ||
        String(s.id || '').toLowerCase().includes(q),
    );
  }
  filtered.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return unlimited ? filtered : filtered.slice(0, limit);
}

export async function renameSession(agent, sessionId, newTitleInput, { status, lock, expectedTitle } = {}) {
  const cfg = loadConfig();
  const adapter = getAdapter(agent);
  const rec = getSessionRecord(agent, sessionId) || {};
  const ctx = await readLiveTitle(adapter, sessionId, { transcriptPath: rec.transcriptPath });
  const existing = parseTitlePrefix(ctx.rawTitle);
  const protection = resolveTitleProtection(rec, ctx);
  const preview = expectedTitle !== undefined;
  if (preview && (protection.locked || ctx.rawTitle !== expectedTitle)) {
    return { ok: false, skipped: true, error: '预览后标题已改变或锁定，请刷新预览' };
  }
  const input = String(newTitleInput || '').trim();
  const prefix = getPrefixForStatus(status, cfg);
  const explicitPrefix = prefix && input.startsWith(`${prefix} `);
  const coreTitle = (explicitPrefix ? input.slice(prefix.length + 1) : input) || protection.coreTitle || existing.coreTitle;
  const finalStatus =
    status !== undefined
      ? status
      : existing.status || rec.status || '';

  const usePrefix = finalStatus && finalStatus !== 'none';
  const finalTitle = composeTitle(finalStatus, coreTitle, cfg, usePrefix && (!preview || cfg.agents[agent].statusPrefix !== false), true);
  if (!finalTitle) {
    return { ok: false, error: 'Title cannot be empty' };
  }

  const wr = await adapter.writeTitle(sessionId, finalTitle, { ...ctx, transcriptPath: ctx.transcriptPath || rec.transcriptPath, expectedTitle: ctx.rawTitle });
  const nextLocked = lock !== undefined ? Boolean(lock) : Boolean(input || protection.locked);
  if (wr.ok) {
    saveWrittenTitle(agent, sessionId, finalTitle, coreTitle, nextLocked, {
      eventId: randomUUID(),
      firstPromptPending: false,
      status: finalStatus === 'none' ? '' : finalStatus,
      cwd: ctx.cwd || rec.cwd || '',
      transcriptPath: ctx.transcriptPath || rec.transcriptPath || '',
    });
  }

  appendEventLog({
    agent,
    sessionId,
    event: 'manual',
    action: 'rename',
    status: finalStatus,
    title: finalTitle,
    locked: nextLocked,
    ok: wr.ok,
    error: wr.error,
  });

  return {
    ok: wr.ok,
    agent,
    sessionId,
    title: finalTitle,
    coreTitle,
    status: finalStatus,
    locked: nextLocked,
    error: wr.error,
  };
}

export async function lockSession(agent, sessionId, locked) {
  const rec = getSessionRecord(agent, sessionId);
  const live = await readLiveTitle(getAdapter(agent), sessionId, { transcriptPath: rec?.transcriptPath });
  const { coreTitle } = resolveTitleProtection(rec, live);
  const next = upsertSessionRecord(agent, sessionId, {
    locked: Boolean(locked), coreTitle, unlockedCore: locked ? undefined : coreTitle,
    eventId: randomUUID(), firstPromptPending: false,
  });
  return { ok: true, agent, sessionId, locked: next.locked, coreTitle: next.coreTitle || '' };
}

export async function regenerateSingleSession(agent, sessionId, { apply = true } = {}) {
  const cfg = loadConfig();
  const adapter = getAdapter(agent);
  const rec = getSessionRecord(agent, sessionId) || {};
  const ctx = await adapter.readContext(sessionId, { transcriptPath: rec.transcriptPath });
  if (ctx.offline || resolveTitleProtection(rec, ctx).locked) {
    return { ok: false, skipped: true, error: ctx.offline ? '客户端离线' : '此标题已受保护，请先解锁' };
  }
  const llmRes = await summarizeTitleAndState(
    {
      userMessages: ctx.userMessages,
      assistantMessage: ctx.assistantMessage,
      currentTitle: parseTitlePrefix(ctx.rawTitle).coreTitle,
      forceRetitle: true,
      eventHint: 'stop',
    },
    cfg,
  );
  const status = llmRes.state || 'done';
  const finalTitle = composeTitle(status, llmRes.title, cfg, cfg.agents?.[agent]?.statusPrefix !== false);
  if (!apply) {
    return {
      ok: true,
      dryRun: true,
      agent,
      sessionId,
      oldTitle: ctx.rawTitle,
      newTitle: finalTitle,
      status,
      source: llmRes.source,
    };
  }
  const live = await readLiveTitle(adapter, sessionId, ctx);
  const latest = getSessionRecord(agent, sessionId);
  if (live.rawTitle !== ctx.rawTitle || latest?.eventId !== rec.eventId || resolveTitleProtection(latest, live).locked) {
    return { ok: false, skipped: true, error: '生成期间标题或会话状态已改变，已保留当前标题' };
  }
  const wr = await adapter.writeTitle(sessionId, finalTitle, { ...ctx, expectedTitle: live.rawTitle });
  if (wr.ok) {
    saveWrittenTitle(agent, sessionId, finalTitle, llmRes.title, false, {
      eventId: randomUUID(), firstPromptPending: false,
      status,
      llmTitledTurn: Math.max(1, rec.turnCount || 1),
      cwd: ctx.cwd || rec.cwd || '',
      transcriptPath: ctx.transcriptPath || rec.transcriptPath || '',
      lastWriteError: '',
    });
  }
  appendEventLog({
    agent,
    sessionId,
    event: 'regenerate',
    action: llmRes.source,
    model: llmRes.model,
    status,
    title: finalTitle,
    ok: wr.ok,
    error: wr.error || llmRes.error,
  });
  return {
    ok: wr.ok,
    agent,
    sessionId,
    oldTitle: ctx.rawTitle,
    newTitle: finalTitle,
    status,
    source: llmRes.source,
    error: wr.error || llmRes.error,
  };
}

export async function backfillSessions({
  agent = 'all',
  limit = 15,
  dryRun = true,
  onlyNeedsFix = true,
  concurrency = 6,
  sessionIds = null,
  onProgress = null,
} = {}) {
  const cfg = loadConfig();
  const unlimited = Number(limit) <= 0;
  const list = await listAllSessions({ agent, limit: unlimited ? 0 : Math.max(limit * 2, 30) });
  let targets = list.filter((s) => !s.offline && !s.locked);
  if (Array.isArray(sessionIds) && sessionIds.length > 0) {
    const idSet = new Set(sessionIds);
    targets = targets.filter((s) => idSet.has(s.id) || idSet.has(`${s.agent}:${s.id}`));
  } else if (onlyNeedsFix) {
    targets = targets.filter((s) => s.needsRetitle || s.status === 'untagged');
  }
  if (!unlimited) {
    targets = targets.slice(0, Math.min(2000, Math.max(1, Number(limit))));
  }

  // Save rollback snapshot before real batch writes
  let snapshotPath = null;
  if (!dryRun && targets.length > 0) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    snapshotPath = path.join(BACKUPS_DIR, `titles-snapshot-${stamp}.json`);
    atomicWriteJson(snapshotPath, {
      createdAt: new Date().toISOString(),
      count: targets.length,
      items: targets.map((s) => ({
        agent: s.agent,
        sessionId: s.id,
        oldTitle: s.title || '',
        variant: s.variant,
        cwd: s.cwd || '',
        transcriptPath: s.transcriptPath || '',
      })),
    });
  }

  // Stage 1: Read context & call LLM concurrently with bounded pool
  const workerCount = Math.max(1, Math.min(12, Number(concurrency) || 6));
  const planned = new Array(targets.length);
  let cursor = 0;
  let doneLlm = 0;

  async function llmWorker() {
    while (true) {
      const idx = cursor++;
      if (idx >= targets.length) break;
      const s = targets[idx];
      try {
        const adapter = getAdapter(s.agent);
        const ctx = await adapter.readContext(s.id, { transcriptPath: s.transcriptPath, cwd: s.cwd, currentTitle: s.title, variant: s.variant });
        const record = getSessionRecord(s.agent, s.id);
        if (ctx.offline || ctx.rawTitle !== (s.storedTitle ?? s.title) || resolveTitleProtection(record, ctx).locked) {
          planned[idx] = { ok: true, skipped: true, agent: s.agent, sessionId: s.id, oldTitle: s.title, newTitle: ctx.rawTitle };
          continue;
        }
        const hasMessages = Boolean(ctx.userMessages && ctx.userMessages.length > 0);
        if (!hasMessages) {
          // If no transcript messages exist, keep existing non-empty title with a status prefix (never ask LLM to hallucinate "暂无对话内容")
          const existingCore = parseTitlePrefix(ctx.rawTitle || s.title || '').coreTitle;
          if (!existingCore) {
            planned[idx] = { ok: true, skipped: true, reason: 'empty', agent: s.agent, sessionId: s.id, oldTitle: s.title || '', newTitle: s.title || '' };
          } else {
            const fallbackSt = s.status && s.status !== 'untagged' ? s.status : 'done';
            const keptTitle = composeTitle(fallbackSt, existingCore, cfg, cfg.agents?.[s.agent]?.statusPrefix !== false);
            planned[idx] = {
              ok: true,
              agent: s.agent,
              sessionId: s.id,
              oldTitle: ctx.rawTitle || s.title || '',
              newTitle: keptTitle,
              coreTitle: existingCore,
              status: fallbackSt,
              source: 'preserved-no-transcript',
              ctx, eventId: record?.eventId,
            };
          }
        } else {
          let llmRes = await summarizeTitleAndState(
            {
              userMessages: ctx.userMessages,
              assistantMessage: ctx.assistantMessage,
              currentTitle: parseTitlePrefix(ctx.rawTitle).coreTitle,
              forceRetitle: true,
              eventHint: 'stop',
            },
            cfg,
          );
          // One automatic retry if transient HTTP/timeout error
          if (llmRes.source !== 'llm' && cfg.llm?.enabled) {
            await new Promise((r) => setTimeout(r, 600));
            llmRes = await summarizeTitleAndState(
              {
                userMessages: ctx.userMessages,
                assistantMessage: ctx.assistantMessage,
                currentTitle: parseTitlePrefix(ctx.rawTitle).coreTitle,
                forceRetitle: true,
                eventHint: 'stop',
              },
              cfg,
            );
          }
          const isRunningLive = s.runState === 'RUN_STATE_RUNNING';
          const status = isRunningLive ? 'running' : ctx.turnError ? 'error' : llmRes.state || 'done';
          const finalTitle = composeTitle(status, llmRes.title, cfg, cfg.agents?.[s.agent]?.statusPrefix !== false);
          planned[idx] = {
            ok: true,
            agent: s.agent,
            sessionId: s.id,
            oldTitle: ctx.rawTitle || s.title || '',
            newTitle: finalTitle,
            coreTitle: llmRes.title,
            status,
            source: llmRes.source,
            error: llmRes.error,
            ctx, eventId: record?.eventId,
          };
        }
      } catch (err) {
        planned[idx] = {
          ok: false,
          agent: s.agent,
          sessionId: s.id,
          oldTitle: s.title || '',
          newTitle: '',
          error: String(err?.message || err),
        };
      }
      doneLlm++;
      if (typeof onProgress === 'function' && (doneLlm % 20 === 0 || doneLlm === targets.length)) {
        onProgress({ stage: 'llm', done: doneLlm, total: targets.length });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(workerCount, targets.length || 1) }, () => llmWorker()));

  // Stage 2: Serialized safe write-back (avoids SQLite busy locks & JSONL interleaving)
  const items = [];
  if (dryRun) {
    for (const p of planned) {
      if (!p) continue;
      items.push({
        ok: p.ok,
        dryRun: true,
        skipped: Boolean(p.skipped),
        agent: p.agent,
        sessionId: p.sessionId,
        oldTitle: p.oldTitle,
        expectedTitle: p.ctx?.rawTitle ?? p.oldTitle,
        newTitle: p.newTitle,
        status: p.status,
        source: p.source,
        error: p.error,
      });
    }
  } else {
    let written = 0;
    for (const p of planned) {
      if (!p) continue;
      if (p.skipped || !p.ok || !p.newTitle) {
        items.push({
          ok: p.ok,
          skipped: Boolean(p.skipped),
          agent: p.agent,
          sessionId: p.sessionId,
          oldTitle: p.oldTitle,
          newTitle: p.newTitle,
          source: p.source,
          error: p.error,
        });
        continue;
      }
      try {
        const adapter = getAdapter(p.agent);
        const live = await readLiveTitle(adapter, p.sessionId, p.ctx);
        const prev = getSessionRecord(p.agent, p.sessionId);
        if (live.rawTitle !== p.ctx.rawTitle || prev?.eventId !== p.eventId || resolveTitleProtection(prev, live).locked) {
          items.push({ ok: true, skipped: true, agent: p.agent, sessionId: p.sessionId, oldTitle: p.oldTitle, newTitle: live.rawTitle });
          continue;
        }
        const wr = await adapter.writeTitle(p.sessionId, p.newTitle, { ...p.ctx, expectedTitle: live.rawTitle });
        if (wr.ok) {
          saveWrittenTitle(p.agent, p.sessionId, p.newTitle, p.coreTitle, false, {
            eventId: randomUUID(), firstPromptPending: false,
            status: p.status,
            llmTitledTurn: Math.max(1, prev?.turnCount || 1),
            cwd: p.ctx?.cwd || prev?.cwd || '',
            transcriptPath: p.ctx?.transcriptPath || prev?.transcriptPath || '',
          });
        }
        items.push({
          ok: wr.ok,
          agent: p.agent,
          sessionId: p.sessionId,
          oldTitle: p.oldTitle,
          newTitle: p.newTitle,
          status: p.status,
          source: p.source,
          error: wr.error || p.error,
        });
      } catch (err) {
        items.push({
          ok: false,
          agent: p.agent,
          sessionId: p.sessionId,
          oldTitle: p.oldTitle,
          newTitle: p.newTitle,
          source: p.source,
          error: String(err?.message || err),
        });
      }
      written++;
      if (typeof onProgress === 'function' && (written % 50 === 0 || written === planned.length)) {
        onProgress({ stage: 'write', done: written, total: planned.length });
      }
    }
    appendEventLog({
      agent,
      event: 'backfill',
      action: 'batch',
      title: `批量重算 ${items.filter((x) => x.ok && !x.skipped).length}/${items.length} 条`,
      ok: true,
    });
  }

  return {
    dryRun,
    snapshotPath,
    processed: items.length,
    succeeded: items.filter((x) => x.ok && !x.skipped).length,
    skipped: items.filter((x) => x.skipped).length,
    failed: items.filter((x) => !x.ok).length,
    llmCount: items.filter((x) => x.source === 'llm').length,
    fallbackCount: items.filter((x) => x.source && x.source.startsWith('fallback')).length,
    items,
  };
}

export async function restoreSnapshot(snapshotPath) {
  if (!snapshotPath || !fs.existsSync(snapshotPath)) {
    throw new Error(`Snapshot not found: ${snapshotPath}`);
  }
  const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const items = snap?.items || [];
  let restored = 0;
  let failed = 0;
  let skipped = 0;
  for (const it of items) {
    if (!it.oldTitle) continue;
    try {
      const adapter = getAdapter(it.agent);
      const live = await readLiveTitle(adapter, it.sessionId, it);
      const rec = getSessionRecord(it.agent, it.sessionId);
      if (live.rawTitle === it.oldTitle || resolveTitleProtection(rec, live).locked) {
        skipped++;
        continue;
      }
      const wr = await adapter.writeTitle(it.sessionId, it.oldTitle, {
        transcriptPath: it.transcriptPath, variant: live.variant, expectedTitle: live.rawTitle,
      });
      if (wr.ok) {
        restored++;
        const parsed = parseTitlePrefix(it.oldTitle);
        saveWrittenTitle(it.agent, it.sessionId, it.oldTitle, parsed.coreTitle || it.oldTitle, true, {
          eventId: randomUUID(), firstPromptPending: false, status: parsed.status || '',
        });
      } else {
        failed++;
      }
    } catch {
      failed++;
    }
  }
  return { ok: failed === 0, total: items.length, restored, failed, skipped, snapshotPath };
}
