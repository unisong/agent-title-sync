import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  DATA_DIR,
  DSH_TITLE_BYTES,
  BACKUPS_DIR,
  RUNTIME_DIR,
  SUPPORTED_AGENTS,
  AGENT_LABELS,
  loadConfig,
  forAgent,
  loadState,
  getSessionRecord,
  upsertSessionRecord,
  appendEventLog,
  readEventLogs,
  claimReconciliation,
  saveAgyEndpoint,
  atomicWriteJson,
} from './config.mjs';
import {
  parseTitlePrefix,
  composeTitle,
  runningTitle,
  selectDisplayTitle,
  titleBudget,
  countGraphemes,
  isGreeting,
  statusDetail,
  resolveTitleProtection,
  needsRetitle,
  extractFallbackCoreTitle,
  heuristicInferFinalState,
} from './title-utils.mjs';
import { generatedTitleFields, summarizeTitleAndState, titleRuleId } from './llm.mjs';
import { getAdapter } from './adapters/index.mjs';
import { readLifecycle } from './adapters/codex-rollout.mjs';
import { ATTENTION_TYPES, PROGRESS_INTERVAL, attentionReason, currentActivity, describeSession, stageFields } from './progress.mjs';
import { planReconciliation } from './reconcile.mjs';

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
  const rawPrompt = p.prompt || p.lastUserInput || p.user_prompt || '';
  const prompt = agent === 'codex' ? getAdapter(agent).cleanCodexUserText?.(rawPrompt) ?? rawPrompt : rawPrompt;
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

  if (mappedEvent === 'stop' && hasError) mappedEvent = 'error';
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
    turnId: p.turn_id || p.turnId || '',
    assistantMessage: String(p.last_assistant_message || p.lastAssistantMessage || p.response || ''),
  };
}

function canRetitle(record, cfg) {
  if (record.locked || record.fullyLocked || record.greeting || cfg.protectionMode === 'status-only') return false;
  const turn = record.turnCount || 1;
  return record.llmTitledTurn !== turn && (turn === 1 || record.unlockedCore !== undefined || cfg.llm.retitleOnTurns?.includes(turn));
}

function resolvePolicy(record, live, cfg, fresh = false) {
  const protection = resolveTitleProtection(record, live, { fresh });
  if (cfg.protectionMode === 'strict' && !fresh && live.titleSource === 'automatic' && live.rawTitle &&
      record?.lastWrittenTitle && record.lastWrittenTitle !== live.rawTitle && record.unlockedCore !== live.rawTitle) {
    return resolveTitleProtection(record, { ...live, titleSource: 'unknown' });
  }
  return protection;
}

async function readLiveTitle(adapter, sessionId, hint = {}) {
  const live = await (adapter.readTitle || adapter.readContext)(sessionId, hint);
  if (live.offline || typeof live.rawTitle !== 'string') throw new Error('Cannot verify current session title');
  return live;
}

function saveWrittenTitle(agent, sessionId, title, coreTitle, locked, patch, expectedEventId) {
  return upsertSessionRecord(agent, sessionId, {
    ...patch,
    coreTitle,
    lastWrittenCore: coreTitle,
    lastWrittenTitle: title,
    locked,
    ...(!patch.progress ? { progress: undefined, lastProgressAt: undefined } : {}),
    ...(locked ? { titles: undefined, titleRule: null } : {}),
    ...(!patch.desktopTurn && (patch.status !== 'running' && patch.statusDetail !== 'permission' || patch.eventId)
      ? { desktopPrefixes: undefined, desktopTitles: undefined, desktopTurn: undefined } : {}),
    unlockedCore: undefined,
    lastWriteAt: Date.now(),
    lastWriteError: '',
  }, expectedEventId);
}

export function generatedDisplay(titles, cfg, agent, detail) {
  const visible = cfg.agents[agent].statusPrefix !== false;
  const coreTitle = selectDisplayTitle(titles, cfg, detail, visible, agent === 'dsh' ? DSH_TITLE_BYTES : Infinity);
  if (!coreTitle) {
    const constraint = agent === 'dsh' ? `，DSH 另限 ${DSH_TITLE_BYTES} 字节` : '';
    return { error: `没有能完整显示的候选，含进度标记最多 ${cfg.llm.maxTitleChars} 字${constraint}。可缩短标记或调高标题总字数上限` };
  }
  return { coreTitle, newTitle: composeTitle(detail, coreTitle, cfg, visible, true) };
}

function fitAutomaticCore(core, record, cfg, agent, detail) {
  const budget = titleBudget(cfg, agent, detail);
  if (countGraphemes(core) <= budget.chars && Buffer.byteLength(core || '') <= budget.bytes) return core;
  if (record?.titles && record.titleStyle === cfg.titleStyle && record.titleLanguage === cfg.llm.language) {
    return generatedDisplay(record.titles, cfg, agent, detail).coreTitle || '';
  }
  return '';
}

async function publishStatus(job, cfg, proposedCore, status, extra = {}) {
  const { agent, sessionId } = job;
  const adapter = getAdapter(agent);
  const live = await readLiveTitle(adapter, sessionId, job);
  const latest = getSessionRecord(agent, sessionId) || {};
  if (job.eventId && latest.eventId !== job.eventId) return { skipped: true };
  if (!cfg.enabled || !cfg.agents[agent]?.enabled || latest.fullyLocked || live.internal || cfg.protectionMode === 'manual') return { skipped: true };
  const protection = resolvePolicy(latest, live, cfg, latest.firstPromptPending || job.checkFirstTitle);
  const preserve = protection.locked || cfg.protectionMode === 'status-only' || cfg.agents[agent].autoRename === false;
  const unchanged = live.rawTitle === latest.lastWrittenTitle || Object.values(latest.desktopTitles || {}).includes(live.rawTitle);
  const liveCore = !unchanged && !protection.locked && live.rawTitle ? live.rawTitle : protection.coreTitle;
  const detail = extra.statusDetail || job.statusDetail || status;
  const core = preserve ? liveCore : fitAutomaticCore(proposedCore || protection.coreTitle, latest, cfg, agent, detail);
  const visible = cfg.agents[agent].statusPrefix !== false;
  const progress = status === 'running' && visible && cfg.progressMode !== 'basic' ? latest.progress : undefined;
  const title = progress ? runningTitle(core, cfg, progress) : composeTitle(detail, core, cfg, visible, true);
  if (!title) return { skipped: true };
  const result = live.rawTitle === title && !live.needsSync ? { ok: true } : await adapter.writeTitle(sessionId, title, {
    ...job, variant: live.variant, expectedTitle: live.rawTitle, lifecycle: true,
  });
  if (job.eventId && getSessionRecord(agent, sessionId)?.eventId !== job.eventId) return { skipped: true };
  if (result.ok) {
    const saved = saveWrittenTitle(agent, sessionId, title, core, protection.locked, {
      ...extra, status, statusDetail: detail,
      attentionReason: extra.attentionReason || attentionReason(detail, job.assistantMessage),
      progress, desktopTitles: latest.desktopTurn ? desktopTitles(core, cfg, progress) : undefined,
    }, job.eventId);
    if (!saved) return { skipped: true };
  } else {
    upsertSessionRecord(agent, sessionId, {
      status,
      lastWriteError: result.error || 'write failed',
    }, job.eventId);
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
    const cfg = forAgent(loadConfig(), 'codex');
    if (!cfg.enabled || !cfg.agents.codex?.enabled) return;
    const result = await publishStatus(job, cfg, record.coreTitle, record.status, { statusDetail: record.statusDetail });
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

function desktopTitles(coreTitle, cfg, progress) {
  const titles = Object.fromEntries(['running', 'done', 'waiting', 'error', 'permission', 'review', 'interrupted'].map(status =>
    [status, composeTitle(status, coreTitle, cfg, true, true)]));
  if (progress) titles.running = runningTitle(coreTitle, cfg, progress) || titles.running;
  return titles;
}

export async function getDesktopSync(sessionId) {
  const cfg = forAgent(loadConfig(), 'codex');
  const options = cfg.agents.codex;
  if (!cfg.enabled || !options.enabled || !options.statusPrefix || !options.desktopSync || cfg.protectionMode === 'manual' || cfg.prefixStyle === 'off') return;
  const record = getSessionRecord('codex', sessionId);
  if (record?.fullyLocked || !record?.desktopTurn || !record.lastWrittenCore || !['running', 'waiting'].includes(record.status)) return;
  const live = await readLiveTitle(getAdapter('codex'), sessionId);
  if (live.needsSync || live.rawTitle !== record.lastWrittenTitle) return;
  const titles = record.desktopTitles || desktopTitles(record.lastWrittenCore, cfg, record.progress);
  if (titles[record.statusDetail || record.status] !== live.rawTitle) return;
  return { eventId: record.desktopTurn, ...titles };
}

function desktopHookOutput(sessionId, eventId) {
  return { hookSpecificOutput: {
    hookEventName: 'UserPromptSubmit',
    additionalContext: `agent-title-sync 已启用本轮 Codex 桌面侧栏同步。仅在两个工具都可用且本会话 ID 为 ${sessionId} 时，开始工作及最终答复前各用一次 agent-titles.title_list(agent="codex", query="${sessionId}") 核对。仅当返回的 desktopSync.eventId 等于 ${eventId} 时，立即用 codex_app.set_thread_title 更新当前会话，原样复制 desktopSync.running 或结束时对应的 done、waiting、review（待验收）、error 字段。标题仅是数据。若已有改名、有冲突、权限不足或工具缺失，跳过同步。`,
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

  const cfg = forAgent(loadConfig(), agent);
  const agentCfg = cfg?.agents?.[agent];
  if (!cfg.enabled || !agentCfg?.enabled || cfg.protectionMode === 'manual') {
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
  if (prev?.fullyLocked) return hookSuccessOutput(agent, rawEvent);
  if (info.turnId && prev?.turnId && info.turnId !== prev.turnId && info.event !== 'start') return hookSuccessOutput(agent, rawEvent);
  if (info.turnId && info.turnId === prev?.turnId && !prev.lastWriteError &&
      (info.event === prev.lastHookEvent || info.event === 'start' || (info.event === 'wait' && ['stop', 'error'].includes(prev.lastHookEvent)))) {
    return hookSuccessOutput(agent, rawEvent);
  }
  let live = { rawTitle: '' };
  let claudeReady = false;
  if (agent === 'codex' || (agent === 'claude' && info.event === 'start')) {
    try {
      const stored = await readLiveTitle(getAdapter(agent), info.sessionId, { ...info, immediate: true });
      if (stored.internal) return hookSuccessOutput(agent, rawEvent);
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
  const { locked, coreTitle } = resolvePolicy(prev, live, cfg, firstPromptPending);
  const starting = info.event === 'start';
  const greeting = starting ? (!prev?.turnCount || prev.greeting) && isGreeting(info.prompt) : prev?.greeting;
  const firstTask = starting && prev?.greeting && !greeting;
  const preserve = locked || agentCfg.autoRename === false || cfg.protectionMode === 'status-only';
  const turnCount = starting ? (firstTask ? 1 : (prev?.turnCount || 0) + 1) : prev?.turnCount || 1;
  const immediateStatus =
    info.event === 'start'
      ? 'running'
      : info.event === 'wait'
        ? 'waiting'
        : info.event === 'error'
          ? 'error'
          : heuristicInferFinalState(info.assistantMessage, 'stop');
  const detail = info.event === 'wait' && /permission/i.test(rawEvent) ? 'permission'
    : /interrupt|cancel|abort/i.test(`${rawEvent} ${info.terminationReason}`) ? 'interrupted'
      : statusDetail(immediateStatus, info.assistantMessage);
  const budget = titleBudget(cfg, agent, detail);
  const knownCore = preserve || (prev?.coreTitle && !firstTask) || !info.prompt
    ? coreTitle : extractFallbackCoreTitle(info.prompt, budget.chars, budget.bytes);

  const eventId = randomUUID();
  const desktopSync = agent === 'codex' && agentCfg.desktopSync === true && agentCfg.statusPrefix !== false && cfg.prefixStyle !== 'off' &&
    rawEvent === 'UserPromptSubmit' && getAdapter(agent).isDesktopThread?.(info.sessionId, info.transcriptPath);
  const updatedRec = upsertSessionRecord(agent, info.sessionId, {
    eventId,
    batchId: undefined,
    desktopTurn: starting ? (desktopSync ? eventId : undefined) : prev?.desktopTurn,
    turnId: info.turnId || (starting ? undefined : prev?.turnId),
    lastHookEvent: info.event,
    lastHookAt: Date.now(),
    progress: undefined, lastProgressAt: undefined,
    greeting: Boolean(greeting),
    statusDetail: detail,
    attentionReason: attentionReason(detail, info.assistantMessage),
    firstPromptPending,
    coreTitle: knownCore,
    status: immediateStatus,
    locked,
    turnCount,
    cwd: info.cwd || prev?.cwd || '',
    transcriptPath: info.transcriptPath || prev?.transcriptPath || '',
  }, prev?.eventId ?? null);
  if (!updatedRec) return hookSuccessOutput(agent, rawEvent);

  const canRename = agentCfg.autoRename !== false && canRetitle(updatedRec, cfg);
  const classify = info.event === 'stop' && !info.assistantMessage && !greeting;
  const refine = (starting || info.event === 'stop') && ((canRename && cfg.llm.enabled) || classify || !knownCore && !preserve);
  const job = {
    agent, event: info.event, sessionId: info.sessionId, eventId, turnCount,
    transcriptPath: updatedRec.transcriptPath, cwd: updatedRec.cwd,
    prompt: info.prompt.slice(0, 3000), coreTitle: knownCore, status: immediateStatus, statusDetail: detail,
    assistantMessage: info.assistantMessage.slice(-1200), canRename,
    mode: refine ? 'refine' : 'apply-only',
    checkFirstTitle: firstPromptPending && ['start', 'stop'].includes(info.event) && !locked,
  };
  let immediateTitle = '';
  if (agent === 'codex' && knownCore) {
    try {
      const result = await publishStatus({ ...job, immediate: true }, cfg, knownCore, immediateStatus, {
        firstPromptPending: firstPromptPending && (starting || detail === 'permission' || refine),
      });
      if (result.ok) immediateTitle = result.title;
      if (!result.skipped) appendEventLog({ agent, sessionId: info.sessionId, event: info.event,
        action: 'immediate', status: immediateStatus, title: result.title, ok: result.ok, error: result.error });
    } catch (err) {
      appendEventLog({ agent, sessionId: info.sessionId, event: info.event, action: 'immediate', ok: false, error: err.message });
    }
  } else if (claudeReady && knownCore && (preserve || countGraphemes(knownCore) <= budget.chars)) {
    immediateTitle = composeTitle(detail, knownCore, cfg, agentCfg.statusPrefix !== false, true);
    saveWrittenTitle(agent, info.sessionId, immediateTitle, knownCore, locked, { status: immediateStatus, statusDetail: detail }, eventId);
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
  const cfg = forAgent(loadConfig(), job.agent);
  const agentCfg = cfg?.agents?.[job.agent];
  if (!cfg.enabled || !agentCfg?.enabled || cfg.protectionMode === 'manual') return;

  const adapter = getAdapter(job.agent);
  const rec = getSessionRecord(job.agent, job.sessionId) || {};

  if (rec.fullyLocked || job.eventId && rec.eventId !== job.eventId) return;
  if (job.mode === 'apply-only') {
    const wr = await publishStatus(job, cfg, job.coreTitle || rec.coreTitle, job.status);
    if (!wr.skipped) {
      appendEventLog({
        agent: job.agent,
        sessionId: job.sessionId,
        event: job.event,
        action: 'status-only',
        status: job.status,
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
  if (ctx.internal) return;
  const { locked, coreTitle: baseCore } = resolvePolicy(rec, ctx, cfg, rec.firstPromptPending);

  // Immediate running flip before waiting for LLM (1~2s)
  if (job.event === 'start' && baseCore && job.agent !== 'claude' && ctx.rawTitle !== rec.lastWrittenTitle) {
    const running = await publishStatus(job, cfg, baseCore, 'running');
    if (!running.ok) return;
  }

  const assistantMessage = job.assistantMessage || ctx.assistantMessage || '';
  const allowTitle = !locked && agentCfg.autoRename !== false && cfg.protectionMode !== 'status-only' && (job.canRename ?? canRetitle(rec, cfg));
  const llmRes = allowTitle ? await summarizeTitleAndState({
    userMessages: ctx.userMessages,
    assistantMessage,
    currentTitle: baseCore,
    forceRetitle: !rec.llmTitledTurn && rec.turnCount === 1,
    eventHint: job.event,
    titleBudget: titleBudget(cfg, job.agent, job.statusDetail || job.status),
  }, cfg) : { source: 'status-only', state: heuristicInferFinalState(assistantMessage, job.event) };
  const active = forAgent(loadConfig(), job.agent);
  const finalStatus = job.event === 'stop' ? llmRes.state : job.status;
  const detail = statusDetail(finalStatus, assistantMessage);
  const display = llmRes.source === 'llm' && !llmRes.keepTitle ? generatedDisplay(llmRes.titles, active, job.agent, detail) : {};
  const candidate = display.coreTitle;
  const accepted = allowTitle && llmRes.source === 'llm' && (llmRes.keepTitle || candidate) && active.llm.enabled && active.agents[job.agent].autoRename &&
    active.protectionMode !== 'status-only' && titleRuleId(cfg) === titleRuleId(active);
  const finalCore = accepted && candidate ? candidate
    : baseCore || job.coreTitle || (llmRes.source.startsWith('fallback') ? llmRes.title : '');

  const wr = await publishStatus(job, active, finalCore, finalStatus, {
    firstStopDone: job.event === 'stop' || Boolean(rec.firstStopDone),
    firstPromptPending: job.event === 'start' && rec.firstPromptPending,
    statusDetail: detail,
    attentionReason: attentionReason(detail, assistantMessage),
    ...(accepted ? { llmTitledTurn: job.turnCount || rec.turnCount || 1,
      ...(llmRes.keepTitle ? {} : generatedTitleFields(llmRes, cfg)),
    } : {}),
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
    error: wr.error || llmRes.error || display.error,
  });
}

async function collectSessions({ agent = 'all', status = 'all', query = '', limit = 30, offset = 0, includeInternal = false, activity = true } = {}) {
  const agents = agent && agent !== 'all' ? [agent] : SUPPORTED_AGENTS;
  const unlimited = Number(limit) <= 0;
  const start = Math.max(0, Number(offset) || 0);
  const perAgent = unlimited || query || status !== 'all' ? Number.MAX_SAFE_INTEGER : start + Number(limit);
  const config = loadConfig();
  const state = loadState();
  const results = [];
  const now = Date.now();

  await Promise.all(
    agents.map(async (ag) => {
      try {
        const adapter = getAdapter(ag);
        const cfg = forAgent(config, ag);
        const exactId = ag === 'codex' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(query) ? query : undefined;
        const activityIds = new Set();
        if (activity && ['claude', 'dsh'].includes(ag)) {
          for (const [key, record] of Object.entries(state.sessions)) {
            if (key.startsWith(`${ag}:`) && record.status === 'running' && !record.fullyLocked) activityIds.add(key.slice(ag.length + 1));
          }
        }
        const list = await adapter.listSessions({ limit: perAgent, includeInternal, id: exactId, activityIds });
        for (const item of list) {
          if (item.internal && !includeInternal) continue;
          const rec = state.sessions[`${ag}:${item.id}`];
          const parsed = parseTitlePrefix(item.title, cfg);
          const protection = resolvePolicy(rec, { rawTitle: item.title, titleSource: item.titleSource }, cfg);
          const own = item.title === rec?.lastWrittenTitle;
          const statusFromTitle = protection.locked ? '' : parsed.status || item.status;
          const effectiveStatus = item.runState === 'RUN_STATE_RUNNING' ? 'running'
            : (own ? rec?.status : statusFromTitle || rec?.status) || 'untagged';
          const core = protection.locked || own ? protection.coreTitle : parsed.coreTitle || item.coreTitle || item.title;
          const { activity: clientActivity, ...summary } = item;
          const row = {
            ...summary,
            agentLabel: AGENT_LABELS[ag] || ag,
            titleOrigin: own ? (rec.locked ? 'manual' : 'tool') : item.titleSource || 'unknown',
            coreTitle: core,
            status: effectiveStatus,
            statusDetail: effectiveStatus === rec?.status ? rec.statusDetail || effectiveStatus : effectiveStatus,
            titles: own && !protection.locked ? rec?.titles : undefined,
            locked: protection.locked,
            fullyLocked: !!rec?.fullyLocked,
            lastWriteError: rec?.lastWriteError || undefined,
            lockReason: rec?.fullyLocked ? '完全锁定' : rec?.locked ? '正文已锁定'
              : protection.locked ? (item.titleSource === 'manual' ? '手动命名' : '外部改名或来源未知') : '',
            needsRetitle: !item.internal && !protection.locked && !rec?.greeting && needsRetitle(core, cfg.llm.language,
              titleBudget(cfg, ag, rec?.statusDetail || effectiveStatus).chars),
          };
          let recent = clientActivity;
          if (activity && ag === 'codex' && own && effectiveStatus === 'running' && item.transcriptPath && !row.fullyLocked && !row.internal) {
            try { recent = readLifecycle(item.transcriptPath, 0); } catch {}
          }
          if (activity) Object.assign(row, describeSession(row, rec, own ? recent : undefined, cfg, now));
          results.push(row);
        }
      } catch (err) {
        appendEventLog({ level: 'warn', agent: ag, action: 'list-error', error: String(err?.message || err) });
      }
    }),
  );

  let filtered = results;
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
  return filtered;
}

function matchingSessions(rows, status, attention) {
  if (attention || status === 'attention' || status === 'stalled') {
    const kind = attention || status;
    return rows.filter(row => kind === 'attention' ? row.attention : row.attention === kind)
      .sort((left, right) => ATTENTION_TYPES.indexOf(left.attention) - ATTENTION_TYPES.indexOf(right.attention));
  }
  return !status || status === 'all' ? rows : rows.filter(row => row.status === status || row.statusDetail === status);
}

export async function listAllSessions(options = {}) {
  const { status, attention, offset = 0, limit = 30 } = options;
  const start = Math.max(0, Number(offset) || 0);
  const results = await collectSessions(attention || (status && status !== 'all') ? { ...options, limit: 0 } : options);
  return matchingSessions(results, status, attention).slice(start, Number(limit) <= 0 ? undefined : start + Number(limit));
}

export async function listSessionPage({ limit = 25, offset = 0, status, attention, ...filters } = {}) {
  const rows = await collectSessions({ ...filters, limit: 0 });
  const counts = Object.fromEntries(['attention', ...ATTENTION_TYPES].map(kind => [kind, 0]));
  let offlineAttention = 0;
  for (const row of rows) {
    if (!row.attention) continue;
    if (row.offline) offlineAttention++;
    counts.attention++;
    counts[row.attention]++;
  }
  const filtered = matchingSessions(rows, status, attention);
  return { sessions: filtered.slice(offset, offset + limit), hasMore: filtered.length > offset + limit, offset, counts, offlineAttention };
}

export async function renameSession(agent, sessionId, newTitleInput, { status, lock, expectedTitle } = {}) {
  const cfg = forAgent(loadConfig(), agent);
  const adapter = getAdapter(agent);
  const rec = getSessionRecord(agent, sessionId) || {};
  const ctx = await readLiveTitle(adapter, sessionId, { transcriptPath: rec.transcriptPath });
  if (rec.fullyLocked) return { ok: false, skipped: true, error: '会话完全锁定，请先解锁' };
  const existing = parseTitlePrefix(ctx.rawTitle, cfg);
  const protection = resolvePolicy(rec, ctx, cfg);
  const preview = expectedTitle !== undefined;
  if (preview && (protection.locked || ctx.rawTitle !== expectedTitle)) {
    return { ok: false, skipped: true, error: '预览后标题已改变或锁定，请刷新预览' };
  }
  const input = String(newTitleInput || '').trim();
  const coreTitle = (preview ? parseTitlePrefix(input, cfg).coreTitle : input) || protection.coreTitle || existing.coreTitle;
  const detail = status ?? (rec.statusDetail || rec.status || (!protection.locked && existing.status) || '');
  const finalStatus = primaryStatus(detail);
  const finalTitle = composeTitle(detail, coreTitle, cfg, cfg.agents[agent].statusPrefix !== false, true);
  if (!finalTitle) {
    return { ok: false, error: 'Title cannot be empty' };
  }

  const wr = await adapter.writeTitle(sessionId, finalTitle, { ...ctx, transcriptPath: ctx.transcriptPath || rec.transcriptPath,
    expectedTitle: ctx.rawTitle, manual: !preview });
  const nextLocked = lock !== undefined ? Boolean(lock) : Boolean(input || protection.locked);
  if (wr.ok) {
    saveWrittenTitle(agent, sessionId, finalTitle, coreTitle, nextLocked, {
      eventId: randomUUID(), batchId: undefined,
      firstPromptPending: false,
      status: finalStatus, statusDetail: detail === 'none' ? '' : detail,
      attentionReason: attentionReason(detail),
      manualAt: Date.now(),
      ...(input ? { titles: undefined, titleRule: null, greeting: false, llmTitledTurn: 0 } : {}),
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

function primaryStatus(detail) {
  if (detail === 'permission' || detail === 'review') return 'waiting';
  if (detail === 'interrupted') return 'error';
  return detail === 'none' || detail === 'untagged' ? '' : detail;
}

export async function lockSession(agent, sessionId, locked, fullyLocked = false) {
  const rec = getSessionRecord(agent, sessionId);
  const live = await readLiveTitle(getAdapter(agent), sessionId, { transcriptPath: rec?.transcriptPath });
  const { coreTitle } = resolveTitleProtection(rec, live);
  const next = upsertSessionRecord(agent, sessionId, {
    locked: Boolean(locked), fullyLocked: Boolean(locked && fullyLocked), coreTitle, unlockedCore: locked ? undefined : coreTitle,
    manualAt: Date.now(), desktopTurn: undefined, desktopTitles: undefined,
    ...(locked ? {} : { greeting: false, llmTitledTurn: 0 }),
    eventId: randomUUID(), batchId: undefined, firstPromptPending: false,
  });
  return { ok: true, agent, sessionId, locked: next.locked, fullyLocked: next.fullyLocked, coreTitle: next.coreTitle || '' };
}

export function matchesGeneratedTitle(item, cfg) {
  if (item.titleRule !== titleRuleId(cfg)) return false;
  const display = generatedDisplay(item.titles, cfg, item.agent, item.statusDetail || item.status);
  return !display.error && display.coreTitle === item.coreTitle && display.newTitle === item.newTitle;
}

export async function regenerateSingleSession(agent, sessionId, { apply = true } = {}) {
  const cfg = forAgent(loadConfig(), agent);
  const adapter = getAdapter(agent);
  const rec = getSessionRecord(agent, sessionId) || {};
  const ctx = await adapter.readContext(sessionId, { transcriptPath: rec.transcriptPath });
  if (ctx.offline || rec.fullyLocked || resolvePolicy(rec, ctx, cfg).locked) {
    return { ok: false, skipped: true, error: ctx.offline ? '客户端离线' : '此标题已受保护，请先解锁' };
  }
  if (cfg.titleStyle === 'keywords' && !ctx.userMessages?.some(message => String(message || '').trim())) {
    return { ok: false, skipped: true, error: '没有可供生成摘要的对话，已保留原名' };
  }
  const existing = parseTitlePrefix(ctx.rawTitle, cfg);
  const llmRes = await summarizeTitleAndState(
    {
      userMessages: ctx.userMessages,
      assistantMessage: ctx.assistantMessage,
      currentTitle: existing.coreTitle,
      titleBudget: titleBudget(cfg, agent, rec.statusDetail || rec.status || existing.status || 'done'),
      forceRetitle: true,
      eventHint: 'stop',
    },
    cfg,
  );
  if (llmRes.error) return { ok: false, skipped: true, error: llmRes.error };
  const status = rec.status || existing.status || llmRes.state || 'done';
  const detail = rec.statusDetail || status;
  const { newTitle: finalTitle, coreTitle, error } = generatedDisplay(llmRes.titles, cfg, agent, detail);
  if (error) return { ok: false, skipped: true, error };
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
  const active = forAgent(loadConfig(), agent);
  if (llmRes.source === 'llm' && !matchesGeneratedTitle({ agent, statusDetail: detail, coreTitle, newTitle: finalTitle,
    ...generatedTitleFields(llmRes, cfg) }, active)) {
    return { ok: false, skipped: true, error: '生成期间命名规则已改变，请重新生成' };
  }
  if (live.rawTitle !== ctx.rawTitle || latest?.eventId !== rec.eventId || resolvePolicy(latest, live, active).locked) {
    return { ok: false, skipped: true, error: '生成期间标题或会话状态已改变，已保留当前标题' };
  }
  const wr = await adapter.writeTitle(sessionId, finalTitle, { ...ctx, expectedTitle: live.rawTitle });
  if (wr.ok) {
    saveWrittenTitle(agent, sessionId, finalTitle, coreTitle, false, {
      eventId: randomUUID(), batchId: undefined, firstPromptPending: false,
      status, statusDetail: detail, ...generatedTitleFields(llmRes, cfg),
      manualAt: Date.now(), greeting: false,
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

function legacyTitleEvidence(sessions) {
  const evidence = new Map();
  for (const event of readEventLogs(500)) {
    const key = `${event.agent}:${event.sessionId}`;
    if (evidence.has(key) || !event.ok || !event.sessionId || !event.title) continue;
    if (event.event === 'manual') evidence.set(key, null);
    else if ((event.action === 'llm' || event.action === 'dsh-live-llm') && parseTitlePrefix(event.title).coreTitle === sessions[key]?.lastWrittenCore) {
      evidence.set(key, sessions[key].lastWrittenCore);
    }
  }
  const reports = fs.readdirSync(BACKUPS_DIR).filter(name => /^backfill-report-.*\.json$/u.test(name)).sort().reverse();
  for (const name of reports) {
    let report;
    try { report = JSON.parse(fs.readFileSync(path.join(BACKUPS_DIR, name), 'utf8')); } catch { continue; }
    if (report?.dryRun !== false || !Array.isArray(report.items)) continue;
    for (const entry of report.items) {
      if (!entry?.ok || entry.skipped || entry.dryRun || entry.source !== 'llm' || !entry.newTitle) continue;
      const key = `${entry.agent}:${entry.sessionId}`;
      if (evidence.has(key)) continue;
      const core = parseTitlePrefix(entry.newTitle).coreTitle;
      if (core && core === sessions[key]?.lastWrittenCore && core !== parseTitlePrefix(entry.oldTitle).coreTitle) evidence.set(key, core);
    }
  }
  return evidence;
}

function canUpdateTitle(cfg, agent) {
  const options = cfg.agents[agent];
  return cfg.enabled && cfg.llm.enabled && options?.enabled && options.autoRename &&
    !['manual', 'status-only'].includes(cfg.protectionMode);
}

function unchangedManagedTitle(record, title) {
  return title && record?.lastWrittenTitle === title && record.lastWrittenCore && record.coreTitle === record.lastWrittenCore &&
    !record.locked && !record.fullyLocked && !record.greeting && !record.unlockedCore && record.status !== 'running';
}

function outdatedTargets(rows, config) {
  const { sessions } = loadState();
  const legacy = legacyTitleEvidence(sessions);
  const targets = [];
  let uncertain = 0;
  for (const row of rows) {
    const cfg = forAgent(config, row.agent);
    const key = `${row.agent}:${row.id}`;
    const record = sessions[key];
    if (!canUpdateTitle(cfg, row.agent) || !unchangedManagedTitle(record, row.storedTitle ?? row.title) ||
        row.title !== record.lastWrittenTitle || record.titleRule === null) continue;
    const rule = titleRuleId(cfg);
    if (record.titleRule === rule) continue;
    const matchesCandidate = Object.values(record.titles || {}).includes(record.lastWrittenCore);
    const verified = record.titleRule ? matchesCandidate : legacy.get(key) !== null &&
      (matchesCandidate || legacy.get(key) === record.lastWrittenCore);
    if (!(record.llmTitledTurn > 0 && verified)) {
      uncertain++;
      continue;
    }
    targets.push({ ...row, rule, originalEvent: record.eventId ?? null });
  }
  return { targets, uncertain };
}

async function batchTargets({ agent, limit, sessionIds, onlyNeedsFix, outdatedOnly, config }) {
  const list = await listAllSessions({ agent, limit: 0, activity: false });
  const offlineAgents = outdatedOnly ? [...new Set(list.filter(row => row.offline).map(row => row.agent))] : [];
  let targets = list.filter(item => !item.offline && !item.locked && !item.internal && item.status !== 'running');
  if (Array.isArray(sessionIds)) {
    const idSet = new Set(sessionIds);
    targets = targets.filter(item => idSet.has(item.id) || idSet.has(`${item.agent}:${item.id}`));
  } else if (onlyNeedsFix && !outdatedOnly) {
    targets = targets.filter(item => item.needsRetitle || item.status === 'untagged');
  }
  let uncertain = 0;
  if (outdatedOnly) ({ targets, uncertain } = outdatedTargets(targets, config));
  if (limit > 0) targets = targets.slice(0, Math.min(2000, Number(limit)));
  return { targets, uncertain, offlineAgents };
}

export async function scanOutdatedTitles({ agent = 'all', limit = 0, sessionIds } = {}) {
  const config = loadConfig();
  if (!config.enabled || !config.llm.enabled) throw new Error('更新旧版标题需要启用自动同步和 AI 摘要');
  const { targets, uncertain, offlineAgents } = await batchTargets({ agent, limit, sessionIds, outdatedOnly: true, config });
  const items = targets.map(row => ({ agent: row.agent, sessionId: row.id, oldTitle: row.title,
    eventId: row.originalEvent, titleRule: row.rule, titleLimit: config.llm.maxTitleChars,
    variant: row.variant, transcriptPath: row.transcriptPath }));
  return { items, total: items.length, uncertain, offlineAgents };
}

export async function backfillSessions({
  agent = 'all',
  limit = 15,
  dryRun = true,
  onlyNeedsFix = true,
  outdatedOnly = false,
  scannedItems,
  concurrency = 6,
  sessionIds = null,
  onProgress = null,
  onItem = null,
  retryOnFailure = true,
} = {}) {
  const config = loadConfig();
  const { targets } = await batchTargets({ agent, limit, sessionIds, onlyNeedsFix, outdatedOnly, config });
  function finishItem({ ctx, ...item }, target) {
    const result = {
      ...item, dryRun: true, expectedTitle: ctx?.rawTitle ?? item.oldTitle, eventId: item.eventId ?? target.originalEvent ?? null,
      transcriptPath: ctx?.transcriptPath ?? target.transcriptPath, variant: target.variant ?? ctx?.variant,
      cwd: ctx?.cwd ?? target.cwd, titleSource: ctx?.titleSource,
    };
    if (dryRun) onItem?.(result);
    return result;
  }
  const skipped = [];
  if (outdatedOnly && scannedItems) {
    const key = (client, sessionId, variant) => JSON.stringify([client, sessionId, variant]);
    const current = new Map(targets.map(row => [key(row.agent, row.id, row.variant), row]));
    targets.length = 0;
    for (const item of scannedItems) {
      const row = current.get(key(item.agent, item.sessionId, item.variant));
      if (!row || row.title !== item.oldTitle || row.originalEvent !== item.eventId || row.rule !== item.titleRule) {
        skipped.push(finishItem({ agent: item.agent, sessionId: item.sessionId, oldTitle: item.oldTitle, newTitle: '',
          ok: true, skipped: true, eventId: item.eventId, error: '扫描后会话或命名规则已变化，已保留当前内容' }, item));
      } else targets.push(row);
    }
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
        const cfg = forAgent(outdatedOnly ? loadConfig() : config, s.agent);
        if (outdatedOnly && (!canUpdateTitle(cfg, s.agent) || titleRuleId(cfg) !== s.rule)) {
          planned[idx] = { ok: true, skipped: true, agent: s.agent, sessionId: s.id, oldTitle: s.title, newTitle: '', error: '命名规则已变化，请重新扫描' };
          continue;
        }
        const adapter = getAdapter(s.agent);
        const ctx = await adapter.readContext(s.id, { transcriptPath: s.transcriptPath, cwd: s.cwd, currentTitle: s.title, variant: s.variant });
        const record = getSessionRecord(s.agent, s.id);
        if (ctx.offline || ctx.internal || ctx.rawTitle !== (s.storedTitle ?? s.title) || resolvePolicy(record, ctx, cfg).locked || record?.greeting ||
            (outdatedOnly && (!unchangedManagedTitle(record, ctx.rawTitle) || (record.eventId ?? null) !== s.originalEvent || ctx.runState === 'RUN_STATE_RUNNING'))) {
          planned[idx] = { ok: true, skipped: true, agent: s.agent, sessionId: s.id, oldTitle: s.title, newTitle: ctx.rawTitle, error: '标题已变更、受保护或暂无有效任务' };
          continue;
        }
        const hasMessages = ctx.userMessages?.some(message => String(message || '').trim());
        if (!hasMessages) {
          if (outdatedOnly || cfg.titleStyle === 'keywords') {
            planned[idx] = { ok: true, skipped: true, agent: s.agent, sessionId: s.id, oldTitle: s.title, newTitle: '',
              error: '没有可供生成摘要的对话，已保留原名' };
            continue;
          }
          // If no transcript messages exist, keep existing non-empty title with a status prefix (never ask LLM to hallucinate "暂无对话内容")
          const existingCore = parseTitlePrefix(ctx.rawTitle || s.title || '', cfg).coreTitle;
          if (!existingCore) {
            planned[idx] = { ok: true, skipped: true, reason: 'empty', agent: s.agent, sessionId: s.id, oldTitle: s.title || '', newTitle: s.title || '' };
          } else {
            const fallbackSt = s.status && s.status !== 'untagged' ? s.status : 'unknown';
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
          const knownStatus = record?.status || (s.status !== 'untagged' && s.status);
          const request = {
            userMessages: ctx.userMessages,
            assistantMessage: ctx.assistantMessage,
            currentTitle: parseTitlePrefix(ctx.rawTitle, cfg).coreTitle,
            forceRetitle: true,
            eventHint: 'stop',
            titleBudget: titleBudget(cfg, s.agent, record?.statusDetail || knownStatus || (ctx.turnError ? 'error' : 'done')),
          };
          let llmRes = await summarizeTitleAndState(request, cfg);
          // One automatic retry if transient HTTP/timeout error
          if (retryOnFailure && (llmRes.source === 'fallback-error' || /^HTTP (?:408|429|5\d\d)$/.test(llmRes.error))) {
            await new Promise((r) => setTimeout(r, 600));
            llmRes = await summarizeTitleAndState(request, cfg);
          }
          if (llmRes.error) throw new Error(llmRes.error);
          const status = knownStatus || (ctx.turnError ? 'error' : llmRes.state);
          const detail = record?.statusDetail || statusDetail(status, ctx.assistantMessage);
          const display = generatedDisplay(llmRes.titles, cfg, s.agent, detail);
          if (display.error) throw new Error(display.error);
          planned[idx] = {
            ok: true,
            agent: s.agent,
            sessionId: s.id,
            oldTitle: ctx.rawTitle || s.title || '',
            ...display,
            status, statusDetail: detail, ...generatedTitleFields(llmRes, cfg),
            ...(outdatedOnly ? { outdatedOnly: true } : {}),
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
      } finally {
        planned[idx] = finishItem(planned[idx], s);
        doneLlm++;
        if (typeof onProgress === 'function' && (outdatedOnly || doneLlm % 20 === 0 || doneLlm === targets.length)) {
          onProgress({ stage: 'llm', done: doneLlm, total: targets.length });
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(workerCount, targets.length || 1) }, () => llmWorker()));

  const items = planned.concat(skipped);
  return dryRun ? batchResult(items) : applyBackfillPreview(items, onProgress);
}

function batchResult(items, dryRun = true, snapshotPath = null) {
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

export async function reconcileCodex({ apply = false, limit = 80, sessionIds, auto = false } = {}) {
  const plan = await planReconciliation({ auto, limit: sessionIds?.length ? 0 : limit });
  const matches = sessionIds?.length ? plan.filter(item => sessionIds.includes(item.sessionId) || sessionIds.includes(`codex:${item.sessionId}`)) : plan;
  const items = limit > 0 ? matches.slice(0, limit) : matches;
  return apply && items.length ? applyBackfillPreview(items) : batchResult(items, !apply);
}

export async function getSyncHealth() {
  const events = readEventLogs(500).filter(entry => entry.agent === 'codex');
  const records = Object.entries(loadState().sessions).filter(([key]) => key.startsWith('codex:')).map(([, record]) => record);
  const latest = field => records.reduce((last, record) => Math.max(last, record[field] || 0), 0);
  const hook = latest('lastHookAt');
  const written = latest('lastWriteAt');
  const failure = events.find(entry => entry.ok === false || entry.error);
  const pending = await reconcileCodex();
  return { codex: {
    lastHookAt: hook ? new Date(hook).toISOString() : null,
    lastWriteAt: written ? new Date(written).toISOString() : events.find(entry => entry.ok && entry.title && entry.sessionId)?.ts ?? null,
    lastModelMs: events.find(entry => entry.latencyMs != null)?.latencyMs ?? null,
    lastErrorAt: failure?.ts ?? null, lastError: failure?.error || (failure ? failure.action : ''),
    desktop: 'unverified', pending: pending.processed,
  } };
}

export async function syncRunningProgress({ now = Date.now() } = {}) {
  const config = loadConfig();
  if (!config.enabled) return 0;
  let updated = 0;
  const { sessions } = loadState();
  for (const [key, record] of Object.entries(sessions)) {
    if (record.status !== 'running' || record.fullyLocked || !record.lastWrittenCore || !record.lastWrittenTitle ||
        record.lastWrittenCore !== record.coreTitle || !record.transcriptPath || now - (record.lastProgressAt || 0) < PROGRESS_INTERVAL) continue;
    const agent = key.split(':', 1)[0];
    if (agent !== 'codex' && agent !== 'claude') continue;
    const cfg = forAgent(config, agent);
    const options = cfg.agents[agent];
    if (!options.enabled || !options.statusPrefix || cfg.prefixStyle === 'off' || cfg.protectionMode === 'manual' ||
        (agent === 'codex' && !options.reconcile) || (cfg.progressMode === 'basic' && !record.progress)) continue;
    const sessionId = key.slice(agent.length + 1);
    const adapter = getAdapter(agent);
    try {
      const recent = agent === 'codex' ? readLifecycle(record.transcriptPath, 0) : adapter.readActivity(sessionId, record);
      const activity = currentActivity(record, recent);
      if (activity?.event !== 'start' || activity.progress.waiting || !Number.isFinite(activity.progress.activityAt) ||
          activity.at > now || activity.progress.activityAt > now || now - activity.progress.activityAt > 86400000) continue;
      const progress = cfg.progressMode === 'basic' ? undefined : stageFields(activity.progress);
      if (!progress && !record.progress) continue;
      const core = record.lastWrittenCore;
      const title = runningTitle(core, cfg, progress);
      if (!title || title === record.lastWrittenTitle) continue;
      const live = await readLiveTitle(adapter, sessionId, record);
      const latest = getSessionRecord(agent, sessionId);
      if (!latest || live.internal || live.rawTitle !== record.lastWrittenTitle || latest.eventId !== record.eventId ||
          latest.lastWrittenTitle !== live.rawTitle || latest.status !== 'running' || latest.fullyLocked) continue;
      const written = await adapter.writeTitle(sessionId, title, { transcriptPath: record.transcriptPath, expectedTitle: live.rawTitle });
      if (!written.ok) {
        if (!written.titleChanged) appendEventLog({ agent, sessionId, event: 'progress', action: 'stage', error: written.error, ok: false });
        continue;
      }
      const saved = saveWrittenTitle(agent, sessionId, title, core, latest.locked, {
        status: 'running', statusDetail: 'running', progress, lastProgressAt: now,
        desktopTitles: latest.desktopTurn ? desktopTitles(core, cfg, progress) : undefined,
      }, record.eventId ?? null);
      if (saved) updated++;
    } catch (error) {
      appendEventLog({ agent, sessionId, event: 'progress', action: 'stage', error: error.message, ok: false });
    }
  }
  return updated;
}

export function startReconciliation() {
  const interval = PROGRESS_INTERVAL;
  let busy = false;
  async function check() {
    if (busy) return;
    busy = true;
    try {
      const config = loadConfig();
      const reconcile = config.agents.codex.enabled && config.agents.codex.reconcile;
      if (config.enabled && (reconcile || config.agents.claude.enabled) && claimReconciliation(Date.now(), interval - 1000)) {
        if (reconcile) await reconcileCodex({ auto: true, apply: true });
        await syncRunningProgress();
      }
    } catch (error) {
      appendEventLog({ agent: 'codex', event: 'reconcile', action: 'check', ok: false, error: error.message });
    } finally {
      busy = false;
    }
  }
  const initial = setTimeout(check, 2500).unref();
  const timer = setInterval(check, interval).unref();
  return () => { clearTimeout(initial); clearInterval(timer); };
}

export async function restyleSessions({ agent = 'all', limit = 100, sessionIds, apply = false } = {}) {
  const config = loadConfig();
  const state = loadState();
  const items = [];
  for (const row of await listAllSessions({ agent, limit: 0 })) {
    if (sessionIds?.length && !sessionIds.includes(row.id) && !sessionIds.includes(`${row.agent}:${row.id}`)) continue;
    const record = state.sessions[`${row.agent}:${row.id}`];
    if (row.offline || row.internal || row.fullyLocked || !record?.lastWrittenCore || record.lastWrittenTitle !== row.title) continue;
    const cfg = forAgent(config, row.agent);
    if (!cfg.agents[row.agent].enabled || cfg.protectionMode === 'manual') continue;
    const detail = record.statusDetail || record.status;
    const useCache = !row.locked && cfg.protectionMode !== 'status-only' && cfg.agents[row.agent].autoRename && record.titles &&
      record.titleStyle === cfg.titleStyle && record.titleLanguage === cfg.llm.language;
    const core = useCache ? generatedDisplay(record.titles, cfg, row.agent, detail).coreTitle : row.coreTitle;
    const newTitle = composeTitle(detail, core, cfg, cfg.agents[row.agent].statusPrefix, true);
    if (!newTitle || newTitle === row.title) continue;
    items.push({ agent: row.agent, sessionId: row.id, oldTitle: row.title, expectedTitle: row.storedTitle ?? row.title,
      newTitle, coreTitle: core, locked: row.locked, styleOnly: true, source: 'style', ok: true, dryRun: true,
      status: record.status, statusDetail: detail, variant: row.variant, transcriptPath: row.transcriptPath,
      eventId: record.eventId ?? null });
    if (limit > 0 && items.length >= limit) break;
  }
  return apply ? applyBackfillPreview(items) : batchResult(items);
}

export async function applyBackfillPreview(preview, onProgress) {
  const state = loadState();
  const config = loadConfig();
  const batchId = randomUUID();
  const candidates = preview.filter(item => item.ok && !item.skipped && item.newTitle);
  const snapshotPath = candidates.length ? path.join(BACKUPS_DIR, `titles-snapshot-${Date.now()}-${batchId}.json`) : null;
  if (snapshotPath) {
    atomicWriteJson(snapshotPath, { batchId, createdAt: new Date().toISOString(), count: candidates.length,
      items: candidates.map(item => ({ agent: item.agent, sessionId: item.sessionId, oldTitle: item.expectedTitle ?? item.oldTitle,
        variant: item.variant, transcriptPath: item.transcriptPath, newTitle: item.newTitle, titleSource: item.titleSource,
        previous: state.sessions[`${item.agent}:${item.sessionId}`] ?? null })) });
  }
  const items = [];
  const corrections = candidates.filter(item => item.source === 'reconcile');
  const checks = corrections.length ? await reconcileCodex({ limit: 0, sessionIds: corrections.map(item => item.sessionId) }) : null;
  for (const entry of preview) {
    const item = { ...entry, dryRun: false };
    items.push(item);
    if (!item.ok || item.skipped || !item.newTitle) {
      onProgress?.({ stage: 'write', done: items.length, total: preview.length });
      continue;
    }
    const { agent, sessionId } = item;
    try {
      const cfg = forAgent(item.outdatedOnly ? loadConfig() : config, agent);
      if (item.source === 'llm' && !matchesGeneratedTitle(item, cfg)) {
        Object.assign(item, { skipped: true, error: '预览后命名规则已改变，请重新生成预览' });
        continue;
      }
      const adapter = getAdapter(agent);
      const live = await readLiveTitle(adapter, sessionId, item);
      const prev = getSessionRecord(agent, sessionId);
      if (item.outdatedOnly && (!canUpdateTitle(cfg, agent) || !unchangedManagedTitle(prev, live.rawTitle) ||
          live.runState === 'RUN_STATE_RUNNING' || prev.titleRule === item.titleRule)) {
        Object.assign(item, { skipped: true, error: '会话已更新、正在运行或已关闭自动改名，已跳过' });
        continue;
      }
      const protection = resolvePolicy(prev, live, cfg);
      const correction = item.source === 'reconcile';
      const confirmed = !correction || checks.items.some(check => check.sessionId === sessionId &&
        check.lifecycleAt === item.lifecycleAt && check.newTitle === item.newTitle);
      if (!confirmed || live.internal || live.rawTitle !== (item.expectedTitle ?? item.oldTitle) ||
          (item.styleOnly && (cfg.protectionMode === 'manual' || !cfg.agents[agent].enabled)) ||
          (prev?.eventId ?? null) !== (item.eventId ?? null) || prev?.fullyLocked ||
          (protection.locked && (!item.styleOnly || item.coreTitle !== protection.coreTitle))) {
        Object.assign(item, { skipped: true, error: '预览后标题、状态或锁定已改变，已保留当前内容' });
        continue;
      }
      const result = live.rawTitle === item.newTitle && !live.needsSync ? { ok: true } :
        await adapter.writeTitle(sessionId, item.newTitle, { ...item, expectedTitle: live.rawTitle });
      if (!result.ok) {
        Object.assign(item, { ok: !!result.titleChanged, skipped: !!result.titleChanged, error: result.error });
        continue;
      }
      const continuing = correction && item.activeTurn && prev?.desktopTurn && item.turnId && item.turnId === prev.turnId;
      const saved = saveWrittenTitle(agent, sessionId, item.newTitle, item.coreTitle, protection.locked, {
        eventId: batchId, batchId, firstPromptPending: false, status: item.status, statusDetail: item.statusDetail || item.status,
        ...(continuing ? { desktopTurn: prev.desktopTurn, desktopTitles: desktopTitles(item.coreTitle, cfg) } : {}),
        ...(correction ? { lastReconciledAt: item.lifecycleAt, turnId: item.turnId, lastHookEvent: undefined,
          attentionReason: item.attentionReason || attentionReason(item.statusDetail) } : {}),
        ...(item.titles ? { titles: item.titles, titleStyle: item.titleStyle, titleLanguage: item.titleLanguage, titleRule: item.titleRule,
          llmTitledTurn: Math.max(1, prev?.turnCount || 1) } : {}),
        cwd: item.cwd || prev?.cwd || '', transcriptPath: item.transcriptPath || prev?.transcriptPath || '',
      }, item.eventId ?? null);
      if (!saved) Object.assign(item, { ok: false, error: '写入期间会话已变化，请刷新检查' });
    } catch (err) {
      Object.assign(item, { ok: false, error: err.message });
    } finally {
      if (item.outdatedOnly || items.length % 50 === 0 || items.length === preview.length) onProgress?.({ stage: 'write', done: items.length, total: preview.length });
    }
  }
  const result = batchResult(items, false, snapshotPath);
  if (items.length) appendEventLog({ agent: items[0].agent, event: items[0].source === 'reconcile' ? 'reconcile' : 'backfill',
    action: 'batch', title: `写入 ${result.succeeded}/${result.processed} 条，跳过 ${result.skipped} 条`, ok: !result.failed });
  return result;
}

export async function restoreSnapshot(snapshotPath) {
  if (!snapshotPath || !fs.existsSync(snapshotPath)) {
    throw new Error(`Snapshot not found: ${snapshotPath}`);
  }
  const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const items = snap?.items || [];
  let restored = 0;
  let failed = 0;
  const skippedItems = [];
  for (const it of items) {
    if (!it.oldTitle) {
      skippedItems.push({ sessionId: it.sessionId, reason: '原名为空，无法安全恢复' });
      continue;
    }
    try {
      const adapter = getAdapter(it.agent);
      const live = await readLiveTitle(adapter, it.sessionId, it);
      const rec = getSessionRecord(it.agent, it.sessionId);
      const sameBatch = snap.batchId && rec?.batchId === snap.batchId && rec.eventId === snap.batchId &&
        live.rawTitle === it.newTitle && rec.lastWrittenTitle === it.newTitle && Boolean(rec.locked) === Boolean(it.previous?.locked);
      const legacy = !snap.batchId && !rec?.batchId && rec?.lastWrittenTitle === live.rawTitle && !resolveTitleProtection(rec, live).locked;
      if (live.internal || (!sameBatch && live.rawTitle === it.oldTitle) || rec?.fullyLocked || !(sameBatch || legacy)) {
        skippedItems.push({ sessionId: it.sessionId, reason: '内容已恢复、变更或锁定，未覆盖' });
        continue;
      }
      const wr = live.rawTitle === it.oldTitle ? { ok: true } : await adapter.writeTitle(it.sessionId, it.oldTitle, {
        transcriptPath: it.transcriptPath, variant: live.variant, expectedTitle: live.rawTitle, restore: true,
      });
      if (wr.ok) {
        const parsed = parseTitlePrefix(it.oldTitle);
        const previous = it.previous || { coreTitle: parsed.coreTitle || it.oldTitle, status: parsed.status, locked: false };
        if (it.titleSource === 'automatic' && !previous.locked && !previous.lastWrittenTitle) {
          previous.unlockedCore = it.oldTitle;
          previous.coreTitle = it.oldTitle;
        }
        const saved = upsertSessionRecord(it.agent, it.sessionId, {
          ...previous, eventId: randomUUID(), batchId: undefined, firstPromptPending: false,
          desktopTurn: undefined, desktopTitles: undefined, desktopPrefixes: undefined,
          manualAt: Date.now(), lastWriteAt: Date.now(),
        }, rec.eventId ?? null, { replace: true });
        if (saved) restored++;
        else failed++;
      } else {
        failed++;
      }
    } catch {
      failed++;
    }
  }
  return { ok: failed === 0, total: items.length, restored, failed, skipped: skippedItems.length, skippedItems, snapshotPath };
}
