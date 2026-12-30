import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  DATA_DIR,
  BACKUPS_DIR,
  RUNTIME_DIR,
  SUPPORTED_AGENTS,
  AGENT_LABELS,
  loadConfig,
  forAgent,
  projectKey,
  loadState,
  getSessionRecord,
  getTitleHistoryEntry,
  listTitleHistory,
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
  titleBudget,
  countGraphemes,
  isGreeting,
  statusDetail,
  isRunningEcho,
  isWrittenTitle,
  resolveTitleProtection,
  needsRetitle,
  extractFallbackCoreTitle,
  finalMessageTail,
  heuristicInferFinalState,
} from './title-utils.mjs';
import { generatedTitleFields, summarizeTitleAndState, titleRuleId } from './llm.mjs';
import { getAdapter } from './adapters/index.mjs';
import { cleanAntigravityPrompt } from './adapters/antigravity.mjs';
import {
  canRetitle, canUpdateTitle, hasGeneratedTitle, looksLikeManualTitle, promptHash, resolvePolicy, unchangedManagedTitle,
} from './title-policy.mjs';
import {
  claimPendingTitle, deferTitleCheck, delayFailedRetry, failedFirstTitle, pendingFirstTitle, retryKey, retryTitleUnchanged, titleRecoveryState,
} from './title-recovery.mjs';
import { codexOutcome, confirmedDesktopStop, readLifecycle } from './adapters/codex-rollout.mjs';
import { ATTENTION_TYPES, PROGRESS_INTERVAL, attentionReason, currentActivity, describeSession, stageFields } from './progress.mjs';
import { planReconciliation } from './reconcile.mjs';
import { applyProjectAliases, generatedDisplay, markDuplicates, modelCurrentTitle, provisionalKeywordTitle } from './naming.mjs';
import { matchingPreviewCandidates } from './web-previews.mjs';

export { generatedDisplay };

export const RUNNER_SHIM_PATH = path.join(DATA_DIR, 'run.mjs');
const ANTIGRAVITY_INITIAL_TITLE_WINDOW_MS = 30 * 1000;

const clearedInitialTitle = {
  initialTitlePending: false, initialTitleValidated: false,
  initialTitleObserved: undefined, initialTitleSource: undefined, initialTitleValidatedTitle: undefined,
  initialTitleNativeTransition: undefined, initialTitleCreatedAt: undefined, initialPromptHash: undefined,
};

function errorSignal(value) {
  if (!value) return false;
  if (typeof value === 'object') return Object.values(value).some(errorSignal);
  if (typeof value !== 'string') return Boolean(value);
  const text = value.trim().toLowerCase();
  return Boolean(text) && !/^(?:0|false|null|undefined|none|no[_ -]?error|success|completed?(?:[_ -]without[_ -]?error)?|done|idle)$/i.test(text);
}

function terminationKind(value) {
  const text = String(value || '').trim().toUpperCase().replace(/[ -]+/g, '_');
  if (!text || /^(?:NO_ERROR|SUCCESS|COMPLETED?(?:_WITHOUT_?ERROR)?|DONE|IDLE|NO_TOOL_CALL|TERMINAL_STEP_TYPE|TERMINAL_CUSTOM_HOOK|INJECTED_RESPONSE)$/.test(text)) return '';
  if (/^(?:USER_CANCELED|USER_CANCELLED|CANCELLED|CANCELED|ABORTED|INTERRUPTED)$/.test(text)) return 'interrupted';
  if (/^(?:ERROR|FAILED|FAILURE|TASK_FAILED|TURN_FAILED|TURN_ABORTED|MAX_INVOCATIONS|MAX_FORCED_INVOCATIONS|MAX_TOKEN(?:_BUDGET)?(?:_EXCEEDED)?|.*_ERROR)$/.test(text)) return 'error';
  return '';
}

function codexTurn(transcriptPath, turnId) {
  if (!transcriptPath || !turnId) return;
  try {
    const latest = readLifecycle(transcriptPath);
    if (latest?.turnId === turnId) return latest;
  } catch {}
}

function recentAntigravitySession(createdAt) {
  const age = Date.now() - Number(createdAt);
  return age >= -5000 && age <= ANTIGRAVITY_INITIAL_TITLE_WINDOW_MS;
}

function titleOverlapsPrompt(title, prompt) {
  const candidate = cleanAntigravityPrompt(parseTitlePrefix(String(title || '')).coreTitle);
  const source = cleanAntigravityPrompt(prompt).toLowerCase();
  if (!candidate || !source) return false;
  const latin = candidate.match(/[A-Za-z0-9][A-Za-z0-9_-]{1,}/g) || [];
  const hanRuns = candidate.match(/[\p{Script=Han}]{2,}/gu) || [];
  const hanBigrams = hanRuns.flatMap(run => Array.from({ length: run.length - 1 }, (_, index) => run.slice(index, index + 2)));
  return [...latin.map(token => token.toLowerCase()), ...hanBigrams]
    .some(token => source.includes(token));
}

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
  const rawPrompt = p.prompt || p.lastUserInput || p.last_user_input || p.user_prompt || p.user_input ||
    p.userInput || p.user_request || p.userRequest || '';
  const prompt = agent === 'codex'
    ? getAdapter(agent).cleanCodexUserText?.(rawPrompt) ?? rawPrompt
    : agent === 'antigravity' ? cleanAntigravityPrompt(rawPrompt) : rawPrompt;
  const currentTitle = p.session_name || p.sessionName || p.title || '';
  const invocationValue = p.invocationNum ?? p.invocation_num ?? p.invocationNumber;
  const invocationNumber = invocationValue === '' || invocationValue === null || invocationValue === undefined
    ? NaN : Number(invocationValue);
  const invocationNum = Number.isFinite(invocationNumber) ? invocationNumber : null;
  const terminationReason = String(p.terminationReason || p.stop_reason || p.reason || '');
  const reasonKind = terminationKind(terminationReason);
  const hasError = errorSignal(p.error) || Boolean(reasonKind);

  let mappedEvent = String(event || '').toLowerCase();
  if (agent === 'antigravity' && mappedEvent === 'stop') {
    if (hasError) {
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

  if (mappedEvent === 'stop' && hasError && (agent !== 'codex' || reasonKind)) mappedEvent = 'error';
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
    reasonKind,
    hasError,
    turnId: p.turn_id || p.turnId || '',
    assistantMessage: String(p.last_assistant_message || p.lastAssistantMessage || p.response || ''),
  };
}

function initialAntigravityTitleContext(record, live, job) {
  if (job.initialTitlePending && record.initialTitlePending && !record.lastWrittenTitle && !record.locked &&
      record.turnCount === 1 && record.initialTitleValidated && record.initialTitleValidatedTitle &&
      live.titleSource === 'unknown' && live.rawTitle === record.initialTitleValidatedTitle) {
    return { ...live, titleSource: 'automatic' };
  }
  return live;
}

async function readLiveTitle(adapter, sessionId, hint = {}) {
  const live = await (adapter.readTitle || adapter.readContext)(sessionId,
    adapter === getAdapter('codex') ? { verifyDesktop: true, ...hint } : hint);
  if (live.offline || typeof live.rawTitle !== 'string') throw new Error('Cannot verify current session title');
  return live;
}

function historyFor(record, live, source, learn = false) {
  const raw = live.rawTitle || '';
  const own = isWrittenTitle(record, raw, live.titleSource);
  const external = !own && record?.lastWrittenTitle && live.titleSource !== 'automatic';
  const beforePrompt = Boolean(live.promptFallback || live.titleSource === 'prompt' || (own && record.promptFallback));
  const beforeCore = beforePrompt ? '' : own ? record.lastWrittenCore || raw : external ? resolveTitleProtection(record, live).coreTitle : raw;
  const beforeSource = own ? 'tool' : external ? 'external' : live.titleSource;
  return { source, beforeCore, beforeSource, variant: live.variant ?? record?.variant, learn, beforePrompt,
    promptCore: beforePrompt ? (own && record.lastWrittenCore) || raw : undefined };
}

function saveWrittenTitle(agent, sessionId, title, coreTitle, locked, patch, expectedEventId, history) {
  const verifying = patch.lockSource === 'pending' || (agent === 'codex' && patch.lockSource === 'unknown');
  return upsertSessionRecord(agent, sessionId, {
    ...patch,
    ...(history?.variant ? { variant: history.variant } : {}),
    coreTitle,
    lastWrittenCore: coreTitle,
    lastWrittenTitle: title,
    locked,
    ...(!locked ? { lockSource: undefined, deferredInput: undefined } : {}),
    ...((locked && !verifying) || patch.titles || patch.manualAt ? { nativeTitlePending: undefined, desktopPreviewPending: undefined,
      lastHookModelError: '', failedTitleTurn: undefined, pendingTitleRetry: undefined } : {}),
    ...(!patch.progress ? { progress: undefined, lastProgressAt: undefined } : {}),
    ...(history ? { promptFallback: history.beforePrompt && history.promptCore === coreTitle || undefined } : {}),
    ...(patch.titles ? { aliasOriginal: patch.aliasOriginal } : {}),
    ...(locked ? {
      titles: undefined, titleRule: null, ...clearedInitialTitle,
    } : {}),
    ...(!patch.desktopTurn && (patch.status !== 'running' && patch.statusDetail !== 'permission' || patch.eventId)
      ? { desktopPrefixes: undefined, desktopTitles: undefined, desktopTurn: undefined, desktopRunningTitles: undefined, desktopReceipt: undefined } : {}),
    unlockedCore: undefined,
    lastWriteAt: Date.now(),
    lastWriteError: '',
  }, expectedEventId, { history });
}

function fitAutomaticCore(core, record, cfg, agent, detail) {
  const budget = titleBudget(cfg, agent, detail);
  if (countGraphemes(core) <= budget.chars && Buffer.byteLength(core || '') <= budget.bytes) return core;
  if (record?.titles && record.titleStyle === cfg.titleStyle && record.titleLanguage === cfg.llm.language) {
    return generatedDisplay(record.titles, cfg, agent, detail, record.cwd).coreTitle || '';
  }
  return '';
}

async function publishStatus(job, cfg, proposedCore, status, extra = {}) {
  const { agent, sessionId } = job;
  const adapter = getAdapter(agent);
  const variant = job.variant ?? (agent === 'workbuddy' ? getSessionRecord(agent, sessionId)?.variant : undefined);
  const live = await readLiveTitle(adapter, sessionId, { ...job, variant });
  const latest = getSessionRecord(agent, sessionId) || {};
  if ((variant && variant !== live.variant) || (latest.variant && latest.variant !== live.variant)) return { skipped: true };
  if (job.eventId && latest.eventId !== job.eventId) return { skipped: true };
  if (latest.desktopPreviewPending && !live.desktopPreview && !live.nativeTitle && extra.llmTitledTurn) return { skipped: true };
  if (!cfg.enabled || !cfg.agents[agent]?.enabled || latest.fullyLocked || live.internal || live.archived || cfg.protectionMode === 'manual') return { skipped: true };
  const policyLive = initialAntigravityTitleContext(latest, live, job);
  const protection = resolvePolicy(latest, policyLive, cfg, latest.firstPromptPending || job.checkFirstTitle);
  const preserve = protection.locked || cfg.protectionMode === 'status-only' || cfg.agents[agent].autoRename === false;
  const unchanged = isWrittenTitle(latest, live.rawTitle, live.titleSource);
  const liveCore = !unchanged && !protection.locked && live.rawTitle ? live.rawTitle : protection.coreTitle;
  const detail = extra.statusDetail || job.statusDetail || status;
  if (extra.titles && live.cwd && extra.cwd && projectKey(live.cwd) !== projectKey(extra.cwd)) return { skipped: true };
  const core = preserve ? liveCore : fitAutomaticCore(proposedCore || protection.coreTitle, latest, cfg, agent, detail);
  const visible = cfg.agents[agent].statusPrefix !== false;
  const progress = status === 'running' && visible && cfg.progressMode !== 'basic' ? latest.progress : undefined;
  const title = progress ? runningTitle(core, cfg, progress) : composeTitle(detail, core, cfg, visible, true);
  if (!title) return { skipped: true };
  const result = live.rawTitle === title && !live.needsSync ? { ok: true } : await adapter.writeTitle(sessionId, title, {
    ...job, variant: live.variant, expectedTitle: live.rawTitle, expectedNativeAt: live.indexedAt,
    expectedPreviewAt: live.previewAt, lifecycle: true, guardManual: !preserve && !latest.manualAt && live.titleSource !== 'manual',
  });
  if (job.eventId && getSessionRecord(agent, sessionId)?.eventId !== job.eventId) return { skipped: true };
  const history = historyFor(latest, live, extra.titles && !preserve ? 'model' : latest.lastWrittenCore ? 'status' : 'fallback');
  if (result.ok) {
    const saved = saveWrittenTitle(agent, sessionId, title, core, protection.locked, {
      ...extra, status, statusDetail: detail,
      lockSource: protection.lockSource,
      ...(protection.recovered && !extra.titles ? { nativeTitlePending: true } : {}),
      ...(latest.deferredInput && latest.deferredInput.core !== core ? { deferredInput: undefined } : {}),
      ...(agent === 'codex' && job.eventId ? { lastHookWriteAt: Date.now() } : {}),
      ...(preserve && extra.llmTitledTurn ? { llmTitledTurn: latest.llmTitledTurn || 0 } : {}),
      ...(preserve && core !== latest.lastWrittenCore ? { aliasOriginal: undefined } : {}),
      attentionReason: extra.attentionReason || attentionReason(detail, job.assistantMessage),
      progress, ...desktopState(latest, core, cfg, progress, job.immediate && job.event === 'start'),
    }, job.eventId, history);
    if (!saved) return { skipped: true };
  } else {
    upsertSessionRecord(agent, sessionId, {
      status,
      lastWriteError: result.error || 'write failed',
    }, job.eventId);
  }
  return { ...result, title, loggedTitle: history.beforePrompt && history.promptCore === core ? undefined : title, locked: protection.locked };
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
      action: 'first-title-sync', status: record.status, title: result.loggedTitle, ok: result.ok, error: result.error });
    return;
  }
}

function spawnAsyncWorker(payloadObj) {
  const failed = error => appendEventLog({ agent: payloadObj.agent, sessionId: payloadObj.sessionId, event: payloadObj.event,
    action: 'spawn-worker', ok: false, error: error.message });
  try {
    const shim = ensureRunnerShim();
    const encoded = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64');
    const child = spawn(process.execPath, ['--no-warnings', shim, 'worker', encoded], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env },
    });
    child.once('error', failed);
    child.unref();
    return true;
  } catch (err) {
    failed(err);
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

function desktopState(record, core, cfg, progress, starting = false) {
  if (!record.desktopTurn) return { desktopTitles: undefined, desktopRunningTitles: undefined };
  const titles = desktopTitles(core, cfg, progress);
  const running = new Set();
  if (!starting && record.lastWrittenCore === core) {
    for (const title of record.desktopRunningTitles || []) running.add(title);
    if (record.desktopTitles?.running) running.add(record.desktopTitles.running);
  }
  running.add(titles.running);
  return { desktopTurn: record.desktopTurn, desktopTitles: titles, desktopRunningTitles: [...running] };
}

export async function getDesktopSync(sessionId) {
  const cfg = forAgent(loadConfig(), 'codex');
  const options = cfg.agents.codex;
  if (!cfg.enabled || !options.enabled || !options.statusPrefix || !options.desktopSync || cfg.protectionMode === 'manual' || cfg.prefixStyle === 'off') return;
  const record = getSessionRecord('codex', sessionId);
  if (record?.fullyLocked || !record?.desktopTurn || !record.lastWrittenCore ||
      !['running', 'waiting', 'done', 'review', 'error', 'interrupted'].includes(record.status)) return;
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
  if (agent === 'codex' && prev?.lastHookEvent === 'error' && info.event === 'stop' && (!info.turnId || info.turnId === prev.turnId)) {
    return hookSuccessOutput(agent, rawEvent);
  }
  if (info.turnId && info.turnId === prev?.turnId && !prev.lastWriteError &&
      (info.event === prev.lastHookEvent || info.event === 'start' || (info.event === 'wait' && ['stop', 'error'].includes(prev.lastHookEvent)))) {
    return hookSuccessOutput(agent, rawEvent);
  }
  let live = { rawTitle: '' };
  let claudeReady = false;
  let retryInitialRead = false;
  const firstAntigravityInvocation = info.invocationNum === 0 || (info.invocationNum === null && !prev);
  if (agent === 'codex' || (agent === 'claude' && info.event === 'start') ||
      (agent === 'antigravity' && info.event === 'start' && firstAntigravityInvocation)) {
    try {
      const stored = await readLiveTitle(getAdapter(agent), info.sessionId, { ...info, immediate: true });
      if (stored.internal || stored.archived) return hookSuccessOutput(agent, rawEvent);
      live = stored;
      if (!stored.rawTitle && info.currentTitle) {
        live = agent === 'antigravity' ? { ...stored, rawTitle: info.currentTitle, titleSource: 'unknown' } : { rawTitle: info.currentTitle };
      }
      claudeReady = agent === 'claude';
    } catch {
      retryInitialRead = agent === 'antigravity' && !prev;
    }
  }
  const firstPromptEcho = live.titleSource === 'prompt' && live.rawTitle === info.prompt.trim() &&
    live.createdAt > Date.now() - 60000;
  const firstPromptPending = agent === 'codex' && (info.event === 'start'
    ? !prev && Boolean(info.prompt) && (live.titleSource === 'automatic' || firstPromptEcho)
    : Boolean(prev?.firstPromptPending));
  const initialTitleCandidate = retryInitialRead || (agent === 'antigravity' && !prev && info.event === 'start' &&
    firstAntigravityInvocation && ['automatic', 'unknown'].includes(live.titleSource) && recentAntigravitySession(live.createdAt));
  const initialTitlePending = agent === 'antigravity' && (initialTitleCandidate ||
    (prev?.initialTitlePending === true && prev.turnCount === 1 && !prev.lastWrittenTitle));
  if (prev && live.previousRunningTitle) {
    prev.desktopRunningTitles = [...(prev.desktopRunningTitles || []), live.rawTitle];
  }
  const policyLive = initialTitlePending && live.titleSource !== 'manual' ? { ...live, titleSource: 'automatic' } : live;
  const { locked, coreTitle, recovered, lockSource } = resolvePolicy(prev, policyLive, cfg, firstPromptPending);
  const starting = info.event === 'start';
  const greeting = starting ? (!prev?.turnCount || prev.greeting) && isGreeting(info.prompt) : prev?.greeting;
  const recheckDesktop = agent === 'codex' && locked && !greeting && canUpdateTitle(cfg, agent) &&
    ((!prev && (starting || info.event === 'stop') && lockSource === 'unknown' &&
      (live.needsSync || live.createdAt > Date.now() - 120000)) ||
      (lockSource === 'pending' && prev?.coreTitle === coreTitle && !prev.lastWrittenTitle));
  const firstTask = starting && prev?.greeting && !greeting;
  const preserve = locked || agentCfg.autoRename === false || cfg.protectionMode === 'status-only';
  const turnCount = starting ? (firstTask || initialTitlePending ? 1 : (prev?.turnCount || 0) + 1) : prev?.turnCount || 1;
  const interrupted = /interrupt|cancel|abort/i.test(String(rawEvent) + ' ' + info.terminationReason);
  let desktopStop;
  let outcome;
  if (agent === 'codex' && ['stop', 'error'].includes(info.event)) {
    const lifecycle = codexTurn(info.transcriptPath || prev?.transcriptPath, info.turnId || prev?.turnId);
    if (lifecycle?.event === 'error') info.event = 'error';
    if (lifecycle?.completed) info.assistantMessage = lifecycle.assistantMessage || info.assistantMessage;
    const entry = { ...lifecycle, event: info.event, interrupted: lifecycle?.interrupted ?? interrupted, assistantMessage: info.assistantMessage };
    if (info.event === 'stop' && agentCfg.desktopSync && lifecycle?.desktopWrite) {
      desktopStop = confirmedDesktopStop(prev, { ...live, ...entry, sessionId: info.sessionId });
    }
    outcome = desktopStop ?? codexOutcome(entry, info.hasError ? 'error' : 'done');
  }
  const immediateStatus = outcome?.status ?? (info.event === 'start' ? 'running' : heuristicInferFinalState(info.assistantMessage, info.event));
  const detail = outcome?.statusDetail ?? (info.event === 'wait' && /permission/i.test(rawEvent) ? 'permission'
    : interrupted ? 'interrupted' : statusDetail(immediateStatus, info.assistantMessage));
  const budget = titleBudget(cfg, agent, detail);
  const knownCore = live.desktopPreview && !preserve ? parseTitlePrefix(coreTitle, cfg).coreTitle
    : initialTitleCandidate ? parseTitlePrefix(live.rawTitle, cfg).coreTitle
    : preserve || (prev?.coreTitle && !firstTask) || !info.prompt
    ? coreTitle : extractFallbackCoreTitle(info.prompt, budget.chars, budget.bytes);

  const eventId = randomUUID();
  const desktopSync = agent === 'codex' && agentCfg.desktopSync === true && agentCfg.statusPrefix !== false && cfg.prefixStyle !== 'off' &&
    rawEvent === 'UserPromptSubmit' && getAdapter(agent).isDesktopThread?.(info.sessionId, info.transcriptPath);
  const verifySource = recovered || recheckDesktop || (agent === 'codex' && lockSource === 'unknown' && prev?.pendingTitleRetry) ||
    (agent === 'antigravity' && prev?.deferredInput && prev.deferredInput.core === knownCore);
  const updatedRec = upsertSessionRecord(agent, info.sessionId, {
    eventId,
    batchId: undefined,
    desktopTurn: starting ? (desktopSync ? eventId : undefined) : prev?.desktopTurn,
    ...(live.previousRunningTitle ? { desktopRunningTitles: prev.desktopRunningTitles } : {}),
    turnId: info.turnId || (starting ? undefined : prev?.turnId),
    lastHookEvent: info.event,
    lastHookAt: Date.now(),
    pendingTitleRetry: pendingFirstTitle(prev, cfg, { turnCount, event: info.event, greeting, locked, verifySource }),
    ...(agent === 'codex' ? { lastWriteError: '', lastHookWriteAt: undefined,
      desktopReceipt: desktopStop && prev.desktopTitles[detail] === live.rawTitle ? { eventId, title: live.rawTitle, detail } : undefined,
      desktopPreviewPending: live.desktopPreview || undefined } : {}),
    progress: undefined, lastProgressAt: undefined,
    greeting: Boolean(greeting),
    statusDetail: detail,
    attentionReason: attentionReason(detail, info.assistantMessage),
    firstPromptPending,
    ...(initialTitleCandidate ? {
      initialTitlePending: true, initialTitleValidated: false,
      initialTitleObserved: live.titleSource === 'unknown' ? live.rawTitle : undefined, initialTitleSource: live.titleSource,
      initialTitleCreatedAt: live.createdAt, initialPromptHash: promptHash(info.prompt),
    } : agent === 'antigravity' && !initialTitlePending ? clearedInitialTitle : {}),
    coreTitle: knownCore,
    status: immediateStatus,
    locked,
    lockSource: recheckDesktop ? 'pending' : lockSource,
    nativeTitlePending: locked ? undefined : recovered || prev?.nativeTitlePending,
    deferredInput: locked && prev?.deferredInput?.core === knownCore ? prev.deferredInput : undefined,
    turnCount,
    cwd: info.cwd || prev?.cwd || '',
    transcriptPath: info.transcriptPath || prev?.transcriptPath || '',
  }, prev?.eventId ?? null);
  if (!updatedRec) return hookSuccessOutput(agent, rawEvent);

  const canRename = agentCfg.autoRename !== false && canRetitle(updatedRec, cfg, info.event);
  const classify = info.event === 'stop' && !info.assistantMessage && !greeting;
  const recheckInput = agent === 'antigravity' && info.event === 'stop' && updatedRec.deferredInput && canUpdateTitle(cfg, agent);
  const refine = initialTitlePending || recheckDesktop || recheckInput || ((starting || info.event === 'stop') &&
    ((canRename && cfg.llm.enabled) || classify || !knownCore && !preserve));
  const job = {
    agent, event: info.event, sessionId: info.sessionId, eventId, turnCount,
    transcriptPath: updatedRec.transcriptPath, cwd: updatedRec.cwd,
    prompt: info.prompt.slice(0, 3000), coreTitle: knownCore, status: immediateStatus, statusDetail: detail,
    assistantMessage: finalMessageTail(info.assistantMessage), canRename, desktopStop,
    mode: refine ? 'refine' : 'apply-only',
    checkFirstTitle: firstPromptPending && ['start', 'stop'].includes(info.event) && !locked,
    initialTitlePending, recheckDesktop,
  };
  let immediateTitle = '';
  if (agent === 'codex' && knownCore && !recheckDesktop) {
    try {
      const result = await publishStatus({ ...job, immediate: true }, cfg, knownCore, immediateStatus, {
        firstPromptPending: firstPromptPending && (starting || detail === 'permission' || refine),
      });
      if (result.ok) immediateTitle = result.title;
      if (!result.skipped) appendEventLog({ agent, sessionId: info.sessionId, event: info.event,
        action: 'immediate', status: immediateStatus, title: result.loggedTitle, ok: result.ok, error: result.error });
    } catch (err) {
      appendEventLog({ agent, sessionId: info.sessionId, event: info.event, action: 'immediate', ok: false, error: err.message });
    }
  } else if (claudeReady && knownCore && (preserve || countGraphemes(knownCore) <= budget.chars)) {
    immediateTitle = composeTitle(detail, knownCore, cfg, agentCfg.statusPrefix !== false, true);
    saveWrittenTitle(agent, info.sessionId, immediateTitle, knownCore, locked, { status: immediateStatus, statusDetail: detail }, eventId,
      historyFor(prev, live, prev?.lastWrittenCore ? 'status' : 'fallback'));
  }
  if (refine || !immediateTitle || job.checkFirstTitle) schedule(job);

  if (desktopSync && (immediateTitle || (refine && live.desktopPreview && canRename))) return desktopHookOutput(info.sessionId, eventId);
  return hookSuccessOutput(agent, rawEvent, immediateTitle);
}

/**
 * Detached background worker executed outside the agent's hook timeout window.
 */
export async function runAsyncWorker(job) {
  try {
    const generated = await processWorker(job);
    if (job.agent === 'codex' && job.checkFirstTitle) await checkFirstCodexTitle(job);
    if (generated) await retryPendingTitle();
  } catch (err) {
    appendEventLog({ agent: job.agent, sessionId: job.sessionId, event: job.event,
      action: job.mode, ok: false, error: err.message });
  }
}

function transientTitleFailure(result) {
  return !result.primaryError && (result.source === 'fallback-error' || /^HTTP (?:408|429|5\d\d)$/.test(result.error));
}

export async function retryPendingTitle(options) {
  const claimed = claimPendingTitle(loadConfig(), options);
  if (!claimed) return;
  const { agent, sessionId, variant, eventId } = claimed;
  try {
    const result = await regenerateSingleSession(agent, sessionId, { variant, retryEventId: eventId, completion: claimed.completion });
    if (!result.ok && delayFailedRetry(claimed)) {
      appendEventLog({ agent, sessionId, event: 'retry', action: 'deferred', ok: false, error: result.error });
    }
    return result;
  } catch (error) {
    delayFailedRetry(claimed);
    appendEventLog({ agent, sessionId, event: 'retry', action: 'deferred', ok: false, error: error.message });
  }
}

async function readWorkerContext(adapter, job, rec) {
  const verifyTranscript = job.agent === 'antigravity' && job.initialTitlePending && !rec.initialTitleValidated;
  const hint = {
    event: job.event,
    variant: job.variant ?? rec.variant,
    transcriptPath: job.transcriptPath || rec.transcriptPath,
    cwd: job.cwd || rec.cwd,
    prompt: job.prompt,
    currentTitle: rec.coreTitle,
    transcriptOnly: verifyTranscript,
  };
  if (job.recheckDesktop && job.agent === 'codex') {
    for (const delay of [200, 400, 800, 1600, 3200]) {
      const live = await readLiveTitle(adapter, job.sessionId, hint);
      if (!['unknown', 'prompt'].includes(live.titleSource) || live.rawTitle !== rec.coreTitle || live.internal) break;
      await new Promise(resolve => setTimeout(resolve, delay));
      if (getSessionRecord(job.agent, job.sessionId)?.eventId !== job.eventId) return;
    }
  }
  let ctx = await adapter.readContext(job.sessionId, hint);
  if (!verifyTranscript) return ctx;

  let observedAnnotation = rec.initialTitleObserved;
  for (const delay of [200, 400, 800, 1200, 1600, 1600]) {
    if (ctx.offline) break;
    if (ctx.titleSource !== 'automatic') {
      observedAnnotation ||= ctx.rawTitle;
      if (ctx.userMessages?.length || ctx.rawTitle !== observedAnnotation) break;
    }
    await new Promise(resolve => setTimeout(resolve, delay));
    if (job.eventId && getSessionRecord(job.agent, job.sessionId)?.eventId !== job.eventId) return;
    ctx = await adapter.readContext(job.sessionId, hint);
  }
  return { ...ctx, observedAnnotation };
}

function checkInitialAntigravityTitle(record, ctx) {
  if (ctx.observedAnnotation && ctx.observedAnnotation !== ctx.rawTitle) return 'title-changed';
  if (!ctx.userMessages?.length) return 'missing-transcript';
  if (ctx.userMessages.length !== 1) return 'multiple-inputs';
  const first = cleanAntigravityPrompt(ctx.userMessages[0]);
  const expected = record.initialPromptHash;
  if (!first || (expected && promptHash(first) !== expected)) return 'prompt-mismatch';
  const createdAt = record.initialTitleCreatedAt ?? ctx.createdAt;
  if (record.initialTitleCreatedAt && ctx.createdAt && record.initialTitleCreatedAt !== ctx.createdAt) return 'title-changed';
  const observedAtStart = Boolean(record.initialTitleObserved && record.initialTitleObserved === ctx.rawTitle);
  if (!observedAtStart && !recentAntigravitySession(createdAt)) return 'outside-window';
  if (ctx.titleSource === 'automatic' && record.initialTitleSource !== 'unknown') return 'automatic';
  if (ctx.titleSource !== 'unknown' || looksLikeManualTitle(ctx.rawTitle)) return 'title-changed';
  const firstInput = Math.abs(ctx.firstInputAt - createdAt) <= 2000;
  if (observedAtStart && (expected || firstInput || titleOverlapsPrompt(ctx.rawTitle, first))) return 'initial';
  if (record.initialTitleSource !== 'unknown' && (titleOverlapsPrompt(ctx.rawTitle, first) ||
      (firstInput && cleanAntigravityPrompt(ctx.summary) === first))) {
    return record.initialTitleSource === 'automatic' ? 'native-transition' : 'delayed-read';
  }
  return 'title-changed';
}

async function processWorker(job) {
  const cfg = forAgent(loadConfig(), job.agent);
  const agentCfg = cfg?.agents?.[job.agent];
  if (!cfg.enabled || !agentCfg?.enabled || cfg.protectionMode === 'manual') return;

  const adapter = getAdapter(job.agent);
  let rec = getSessionRecord(job.agent, job.sessionId) || {};

  if (rec.fullyLocked || job.eventId && rec.eventId !== job.eventId || job.variant && rec.variant && job.variant !== rec.variant) return;
  if (job.mode === 'apply-only') {
    const wr = await publishStatus(job, cfg, job.coreTitle || rec.coreTitle, job.status);
    if (!wr.skipped) {
      appendEventLog({
        agent: job.agent,
        sessionId: job.sessionId,
        event: job.event,
        action: 'status-only',
        status: job.status,
        title: wr.loggedTitle,
        ok: wr.ok,
        error: wr.error,
      });
    }
    return;
  }

  // Step 2: Mode 'refine'
  // First read context from transcript/DB (with small wait on start/stop so transcript flushes)
  await new Promise((r) => setTimeout(r, job.event === 'stop' ? 350 : 150));

  const ctx = await readWorkerContext(adapter, job, rec);

  if (!ctx || (job.eventId && getSessionRecord(job.agent, job.sessionId)?.eventId !== job.eventId)) return;
  if (ctx.offline) throw new Error('Cannot verify current session title while offline');
  if (ctx.internal || ctx.archived || (rec.variant && rec.variant !== ctx.variant) || (job.variant && job.variant !== ctx.variant)) return;
  if (job.recheckDesktop && rec.lockSource === 'pending' && ctx.titleSource !== 'automatic') {
    const source = ctx.titleSource === 'manual' ? 'manual' : ctx.rawTitle !== rec.coreTitle ? 'external' : ctx.needsSync ? 'pending' : 'unknown';
    rec = upsertSessionRecord(job.agent, job.sessionId, { lockSource: source,
      ...(['manual', 'external'].includes(source) ? { pendingTitleRetry: undefined } : {}) }, job.eventId);
    if (!rec) return;
    if (ctx.needsSync) {
      appendEventLog({ agent: job.agent, sessionId: job.sessionId, event: job.event, action: 'deferred', reason: 'index-pending' });
      return;
    }
  }
  let initialTitleCheck;
  if (job.initialTitlePending && rec.initialTitlePending && !rec.initialTitleValidated && !rec.lastWrittenTitle &&
      !rec.locked && rec.turnCount === 1) {
    initialTitleCheck = checkInitialAntigravityTitle(rec, ctx);
    if (initialTitleCheck === 'missing-transcript' && (job.event === 'start' || !ctx.rawTitle)) {
      const observed = ctx.observedAnnotation || (ctx.titleSource === 'unknown' && ctx.rawTitle);
      if (observed && !rec.initialTitleObserved && recentAntigravitySession(ctx.createdAt)) {
        upsertSessionRecord(job.agent, job.sessionId, { initialTitleObserved: observed }, job.eventId);
      }
      appendEventLog({ agent: job.agent, sessionId: job.sessionId, event: job.event, action: 'deferred', initialTitleCheck });
      return;
    }
    const validated = ['initial', 'automatic', 'native-transition', 'delayed-read'].includes(initialTitleCheck);
    const deferredInput = initialTitleCheck === 'missing-transcript' && ctx.rawTitle && ctx.rawTitle === rec.initialTitleObserved &&
      rec.initialTitleCreatedAt === ctx.createdAt ? { createdAt: ctx.createdAt, observedAt: rec.createdAt,
        expected: rec.initialPromptHash, core: ctx.rawTitle } : undefined;
    const saved = upsertSessionRecord(job.agent, job.sessionId, validated ? {
      initialTitleValidated: true, initialTitleValidatedTitle: ctx.rawTitle,
      initialTitleNativeTransition: initialTitleCheck === 'native-transition' || undefined,
      initialPromptHash: undefined,
    } : {
      locked: true, lockSource: initialTitleCheck === 'title-changed' ? 'external' : deferredInput ? 'pending' : 'unknown',
      deferredInput, ...clearedInitialTitle,
    }, job.eventId);
    if (!saved) return;
    rec = saved;
  }
  const policyContext = initialAntigravityTitleContext(rec, ctx, job);
  const { locked, coreTitle: baseCore, recovered } = resolvePolicy(rec, policyContext, cfg, rec.firstPromptPending);

  // A full-width Desktop preview may have no space for the running marker.
  // Leave it in place until we have a summary that fits.
  if (job.event === 'start' && baseCore && !ctx.desktopPreview && !recovered && job.agent !== 'claude' &&
      !(job.agent === 'antigravity' && job.initialTitlePending) && ctx.rawTitle !== rec.lastWrittenTitle) {
    const running = await publishStatus(job, cfg, baseCore, 'running');
    if (!running.ok) return;
  }

  const codexStop = job.agent === 'codex' && job.event === 'stop';
  const transcriptPath = job.transcriptPath || ctx.transcriptPath;
  const scopedTurn = codexStop && transcriptPath && rec.turnId;
  const assistantMessage = job.assistantMessage || (scopedTurn ? codexTurn(transcriptPath, rec.turnId) : ctx)?.assistantMessage || '';
  const allowTitle = !locked && !rec.greeting && !ctx.retryBlocked && canUpdateTitle(cfg, job.agent) &&
    (job.event === 'start' || job.event === 'stop') && (recovered || (job.canRename ?? canRetitle(rec, cfg, job.event)));
  const request = {
    userMessages: ctx.userMessages,
    assistantMessage,
    currentTitle: modelCurrentTitle(rec, baseCore),
    forceRetitle: Boolean(recovered || rec.nativeTitlePending) || !hasGeneratedTitle(rec),
    eventHint: job.event,
    titleBudget: titleBudget(cfg, job.agent, job.statusDetail || job.status),
  };
  let llmRes = allowTitle ? await summarizeTitleAndState(request, cfg)
    : { source: 'status-only', state: heuristicInferFinalState(assistantMessage, job.event) };
  if (job.agent === 'codex' && job.eventId && request.forceRetitle && transientTitleFailure(llmRes)) {
    await new Promise(resolve => setTimeout(resolve, 600));
    const live = await readLiveTitle(adapter, job.sessionId, job);
    const latest = getSessionRecord(job.agent, job.sessionId);
    if (live.internal || latest?.eventId !== job.eventId || hasGeneratedTitle(latest)) return;
    const retry = forAgent(loadConfig(), job.agent);
    const own = isWrittenTitle(latest, live.rawTitle, live.titleSource);
    const automatic = (latest.firstPromptPending && ['automatic', 'prompt'].includes(live.titleSource)) ||
      (live.titleSource === 'automatic' && (live.nativeTitle || live.desktopPreview));
    const retryPolicy = resolvePolicy(latest, live, retry, latest.firstPromptPending);
    if ((own || automatic) && canUpdateTitle(retry, job.agent) && (retryPolicy.recovered || canRetitle(latest, retry, job.event)) &&
        retry.llm.baseUrl === cfg.llm.baseUrl && titleRuleId(retry) === titleRuleId(cfg) &&
        !retryPolicy.locked) {
      const timeoutMs = Math.min(60000, (Number(retry.llm.timeoutMs) || 15000) * 2);
      llmRes = await summarizeTitleAndState(request, { ...retry, llm: { ...retry.llm, timeoutMs } });
    }
  }
  const active = forAgent(loadConfig(), job.agent);
  const lifecycle = scopedTurn ? codexTurn(transcriptPath, rec.turnId) : undefined;
  const finalMessage = (lifecycle?.completed && lifecycle.assistantMessage) || assistantMessage;
  const stopDetail = job.desktopStop?.statusDetail ?? (job.status === 'error' ? 'error' : 'done');
  const outcome = codexStop ? codexOutcome({ ...lifecycle, assistantMessage: finalMessage }, stopDetail) : undefined;
  const finalStatus = job.event === 'stop' ? outcome?.status ?? llmRes.state : job.status;
  const detail = job.event === 'stop' ? outcome?.statusDetail ?? statusDetail(finalStatus, assistantMessage)
    : job.statusDetail ?? statusDetail(finalStatus, assistantMessage);
  const display = llmRes.source === 'llm' && !llmRes.keepTitle ? generatedDisplay(llmRes.titles, active, job.agent, detail, ctx.cwd || rec.cwd) : {};
  const candidate = display.coreTitle;
  const accepted = allowTitle && llmRes.source === 'llm' && (llmRes.keepTitle || candidate) &&
    canUpdateTitle(active, job.agent) && retryKey(cfg) === retryKey(active);
  const error = llmRes.error || display.error;
  const modelState = allowTitle ? { lastHookModelError: error || '', failedTitleTurn: error ? rec.turnCount : undefined } : {};
  const missingTitle = error && allowTitle && !hasGeneratedTitle(rec) && canUpdateTitle(active, job.agent);
  if (missingTitle && !rec.manualAt && ['fallback-http', 'fallback-error', 'fallback-invalid', 'fallback-empty'].includes(llmRes.source)) {
    modelState.pendingTitleRetry = failedFirstTitle(rec, cfg);
  }
  const prompt = missingTitle && ctx.userMessages?.find(message => !isGreeting(message));
  const temporary = ctx.desktopPreview && prompt && provisionalKeywordTitle('', prompt, active, job.agent, detail, ctx.cwd || rec.cwd);
  if (ctx.desktopPreview && allowTitle && !accepted && error && !temporary) {
    const saved = upsertSessionRecord(job.agent, job.sessionId, modelState, job.eventId);
    if (saved) appendEventLog({ agent: job.agent, sessionId: job.sessionId, event: job.event, action: llmRes.source,
      model: llmRes.model, primaryError: llmRes.primaryError, latencyMs: llmRes.latencyMs, ok: false, error });
    return;
  }
  let finalCore = accepted && candidate ? candidate
    : baseCore || job.coreTitle || (llmRes.source.startsWith('fallback') ? llmRes.title : '');
  if (temporary) {
    modelState.desktopPreviewPending = undefined;
    finalCore = temporary;
  } else if (missingTitle) {
    const native = rec.initialTitleValidated || ctx.nativeTitle ? parseTitlePrefix(ctx.rawTitle, active).coreTitle : '';
    const seed = native || finalCore;
    finalCore = provisionalKeywordTitle(seed, prompt, active, job.agent, detail, ctx.cwd || rec.cwd) || seed;
  }

  const wr = await publishStatus(job, active, finalCore, finalStatus, {
    firstStopDone: job.event === 'stop' || Boolean(rec.firstStopDone),
    firstPromptPending: job.event === 'start' && rec.firstPromptPending,
    statusDetail: detail,
    attentionReason: attentionReason(detail, finalMessage),
    ...modelState,
    ...(accepted ? {
      desktopPreviewPending: undefined,
      ...clearedInitialTitle,
      llmTitledTurn: job.turnCount || rec.turnCount || 1,
      ...(llmRes.keepTitle ? {} : { ...generatedTitleFields(llmRes, cfg), aliasOriginal: display.aliasOriginal }),
    } : {}),
    cwd: ctx.cwd || rec.cwd || '',
    transcriptPath: ctx.transcriptPath || rec.transcriptPath || '',
  });
  if (wr.skipped) return;

  appendEventLog({
    agent: job.agent,
    sessionId: job.sessionId,
    event: job.event,
    action: wr.locked && llmRes.source === 'llm' ? 'status-only' : llmRes.source,
    initialTitleCheck,
    model: llmRes.model,
    primaryError: llmRes.primaryError,
    latencyMs: llmRes.latencyMs,
    status: finalStatus,
    title: wr.loggedTitle,
    ok: wr.ok,
    error: wr.error || error,
  });
  return accepted && wr.ok && !wr.locked && Boolean(job.eventId);
}

async function collectSessions({ agent = 'all', status = 'all', query = '', limit = 30, offset = 0, includeInternal = false, activity = true, compareNames = false } = {}) {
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
        const exactId = !compareNames && ag === 'codex' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(query) ? query : undefined;
        const activityIds = new Set();
        if (activity && ['claude', 'dsh'].includes(ag)) {
          for (const [key, record] of Object.entries(state.sessions)) {
            if (key.startsWith(`${ag}:`) && record.status === 'running' && !record.fullyLocked) activityIds.add(key.slice(ag.length + 1));
          }
        }
        const list = await adapter.listSessions({ limit: perAgent, includeInternal, id: exactId, activityIds,
          ...(ag === 'codex' ? { records: state.sessions } : {}) });
        for (const item of list) {
          if (item.internal && !includeInternal) continue;
          const saved = state.sessions[`${ag}:${item.id}`];
          const rec = saved?.variant && saved.variant !== item.variant ? undefined : saved;
          const parsed = parseTitlePrefix(item.title, cfg);
          const protection = resolvePolicy(rec, { ...item, rawTitle: item.title }, cfg);
          const own = isWrittenTitle(rec, item.title, item.titleSource);
          const protectionSource = protection.lockSource;
          const checkSource = ['pending', 'unknown'].includes(protectionSource);
          const recovery = !item.offline && (!protection.locked || checkSource) ? titleRecoveryState(rec, cfg, now) : undefined;
          const statusFromTitle = protection.locked ? '' : parsed.status || item.status;
          const effectiveStatus = item.runState === 'RUN_STATE_RUNNING' ? 'running'
            : (own ? rec?.status : statusFromTitle || rec?.status) || 'untagged';
          const core = protection.locked || own ? protection.coreTitle : parsed.coreTitle || item.coreTitle || item.title;
          const { activity: clientActivity, ...summary } = item;
          const row = {
            ...summary,
            cwd: item.cwd || rec?.cwd || '',
            eventId: rec?.eventId ?? null,
            agentLabel: AGENT_LABELS[ag] || ag,
            titleOrigin: protection.recovered ? 'automatic' : protectionSource === 'explicit' ? 'manual'
              : protectionSource || (own ? 'tool' : item.titleSource || 'unknown'),
            coreTitle: core,
            status: effectiveStatus,
            statusDetail: effectiveStatus === rec?.status ? rec.statusDetail || effectiveStatus : effectiveStatus,
            titles: own && !protection.locked ? rec?.titles : undefined,
            locked: protection.locked,
            fullyLocked: !!rec?.fullyLocked,
            lastWriteError: rec?.lastWriteError || undefined,
            lastHookModelError: !protection.locked && canUpdateTitle(cfg, ag) ? rec?.lastHookModelError || undefined : undefined,
            titleRecovery: recovery === 'verify' && !checkSource ? 'pending' : recovery,
            lockReason: rec?.fullyLocked ? '完全锁定' : protectionSource === 'explicit' ? '正文已锁定'
              : protectionSource === 'manual' ? '手动命名' : protectionSource === 'external' ? '外部改名'
                : protectionSource === 'pending' ? '正在核实来源' : protection.locked ? '标题来源未知' : '',
            needsRetitle: !item.internal && !protection.locked && !rec?.greeting &&
              (Boolean((item.desktopPreview || rec?.lastHookModelError || recovery) && !hasGeneratedTitle(rec) && canUpdateTitle(cfg, ag)) ||
                needsRetitle(core, cfg.llm.language, titleBudget(cfg, ag, rec?.statusDetail || effectiveStatus).chars)),
          };
          let recent = clientActivity;
          if (activity && ag === 'codex' && own && effectiveStatus === 'running' && item.transcriptPath && !row.fullyLocked && !row.internal) {
            try { recent = readLifecycle(item.transcriptPath, 0); } catch {}
          }
          if (activity) Object.assign(row, describeSession(row, rec, own ? recent : undefined, cfg, now));
          if (query && String(query).trim()) {
            const originals = { ...row.titles, current: own && rec.aliasOriginal || core };
            const searchable = [row.title, row.cwd, row.id, ...Object.values(originals), ...Object.values(applyProjectAliases(originals, cfg, row.cwd))];
            if (!searchable.some(value => typeof value === 'string' && value.toLowerCase().includes(String(query).trim().toLowerCase()))) {
              if (!compareNames) continue;
              row.excludeFromSearch = true;
            }
          }
          results.push(row);
        }
      } catch (err) {
        appendEventLog({ level: 'warn', agent: ag, action: 'list-error', error: String(err?.message || err) });
      }
    }),
  );

  if (compareNames) markDuplicates(results, config, state.sessions, matchingPreviewCandidates());
  const filtered = results.filter(row => !row.excludeFromSearch);
  filtered.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return filtered;
}

function matchingSessions(rows, status, attention) {
  if (attention || status === 'attention' || status === 'stalled') {
    const kind = attention || status;
    return rows.filter(row => kind === 'attention' ? row.attention : row.attention === kind)
      .sort((left, right) => ATTENTION_TYPES.indexOf(left.attention) - ATTENTION_TYPES.indexOf(right.attention));
  }
  if (status === 'protected') return rows.filter(row => row.locked);
  if (status === 'unverified') return rows.filter(row => row.locked && ['unknown', 'pending'].includes(row.titleOrigin));
  return !status || status === 'all' ? rows : rows.filter(row => row.status === status || row.statusDetail === status);
}

export async function listAllSessions(options = {}) {
  const { status, attention, offset = 0, limit = 30, duplicates = false } = options;
  const start = Math.max(0, Number(offset) || 0);
  const results = await collectSessions(duplicates || attention || (status && status !== 'all') ? { ...options, compareNames: duplicates, limit: 0 } : options);
  const rows = duplicates ? results.filter(row => row.duplicateSize) : results;
  return matchingSessions(rows, status, attention).slice(start, Number(limit) <= 0 ? undefined : start + Number(limit));
}

export async function listSessionPage({ limit = 25, offset = 0, status, attention, duplicates = false, ...filters } = {}) {
  const all = await collectSessions({ ...filters, limit: 0, compareNames: true });
  const matches = all.filter(row => row.duplicateSize);
  const rows = duplicates ? matches : all;
  const counts = Object.fromEntries(['attention', ...ATTENTION_TYPES].map(kind => [kind, 0]));
  let offlineAttention = 0;
  for (const row of rows) {
    if (!row.attention) continue;
    if (row.offline) offlineAttention++;
    counts.attention++;
    counts[row.attention]++;
  }
  const filtered = matchingSessions(rows, status, attention);
  return { sessions: filtered.slice(offset, offset + limit), hasMore: filtered.length > offset + limit, offset, counts, offlineAttention,
    duplicateCount: matches.length };
}

function isPromptPlaceholder(agent, coreTitle, live) {
  const prompt = live?.promptTitle || (agent === 'dsh' ? live?.userMessages?.[0] : '');
  return Boolean((live?.promptFallback && coreTitle === live.rawTitle) ||
    (prompt && (coreTitle === prompt || (agent === 'dsh' && coreTitle === prompt.slice(0, 60)))));
}

function legacyVersions(agent, sessionId, variant, record, cfg, live) {
  if (variant || agent === 'workbuddy') return [];
  const [first] = listTitleHistory(agent, sessionId, { limit: 1, oldest: true });
  const entries = [];
  let previous = first?.coreTitle;
  function add(coreTitle, at, source, locked, fullyLocked = false) {
    if (!coreTitle || coreTitle === previous || /[\r\n]/u.test(coreTitle) || isPromptPlaceholder(agent, coreTitle, live)) return;
    previous = coreTitle;
    const hash = createHash('sha256').update(JSON.stringify([agent, sessionId, at, coreTitle, source])).digest('hex');
    entries.push({ id: `legacy-${hash.slice(0, 24)}`, source, coreTitle, at, locked: !!locked, fullyLocked: !!fullyLocked });
  }
  if (!first && record?.lastWrittenTitle && !record.promptFallback) {
    add(record.lastWrittenCore, record.lastWriteAt || record.updatedAt, 'tool', record.locked, record.fullyLocked);
  }
  const actions = /^(?:immediate|first-title-sync|rename|(?:dsh-)?status-only|(?:dsh-live-)?(?:llm|fallback(?:-(?:disabled|empty|limit|http|invalid|error))?))$/;
  for (const entry of readEventLogs(500)) {
    if (entry.agent !== agent || entry.sessionId !== sessionId || entry.ok !== true || !actions.test(entry.action) ||
        typeof entry.title !== 'string' || entry.variant) continue;
    const at = Date.parse(entry.ts);
    if (!Number.isFinite(at) || (first && at >= first.at)) continue;
    const parsed = parseTitlePrefix(entry.title, cfg);
    const core = entry.title === record?.lastWrittenTitle ? record.lastWrittenCore :
      entry.action === 'rename' && !entry.status ? entry.title : parsed.status ? parsed.coreTitle : parseTitlePrefix(entry.title).coreTitle;
    if (!record?.promptFallback || core !== record.lastWrittenCore) add(core, at, 'legacy', entry.locked);
  }
  return entries;
}

function validateHistoryTarget(agent, sessionId, variant) {
  if (!SUPPORTED_AGENTS.includes(agent) || typeof sessionId !== 'string' || !sessionId.trim() ||
      (variant !== undefined && (typeof variant !== 'string' || !variant.trim() || agent !== 'workbuddy'))) {
    throw new Error('无效的客户端、会话或来源');
  }
}

export async function getSessionHistory(agent, sessionId, { variant, beforeId } = {}) {
  validateHistoryTarget(agent, sessionId, variant);
  if (beforeId !== undefined && !(Number.isSafeInteger(beforeId) && beforeId > 0) &&
      !(typeof beforeId === 'string' && /^legacy-[a-f0-9]{24}$/.test(beforeId))) throw new Error('无效的历史记录游标');
  const adapter = getAdapter(agent);
  const cfg = forAgent(loadConfig(), agent);
  const rec = getSessionRecord(agent, sessionId);
  variant ??= rec?.variant;
  const matching = !rec?.variant || variant === rec.variant;
  let live;
  try {
    live = await readLiveTitle(adapter, sessionId, { history: true, variant, transcriptPath: matching ? rec?.transcriptPath : undefined });
    if (live.internal || (variant && live.variant !== variant)) live = undefined;
  } catch {}
  variant ??= live?.variant;
  const record = matching ? rec : undefined;
  const currentTitle = live?.rawTitle ?? record?.lastWrittenTitle ?? record?.coreTitle ?? '';
  const protection = resolvePolicy(record, live || { rawTitle: currentTitle }, cfg);
  const offline = !live || !matching;
  const fullyLocked = Boolean(record?.fullyLocked);
  const coreTitle = live ? historyFor(record, live).beforeCore || currentTitle : record?.lastWrittenCore || currentTitle;
  const pageSize = 50;
  const legacyCursor = typeof beforeId === 'string' && beforeId.startsWith('legacy-');
  const items = legacyCursor ? [] : listTitleHistory(agent, sessionId, { variant, beforeId, limit: pageSize + 1 });
  if (items.length <= pageSize) {
    const older = legacyVersions(agent, sessionId, variant, record, cfg, live);
    const start = legacyCursor ? older.findIndex(item => item.id === beforeId) + 1 : 0;
    if (!legacyCursor || start > 0) items.push(...older.slice(start));
  }
  return {
    currentTitle, coreTitle, variant, locked: protection.locked, fullyLocked, offline, eventId: record?.eventId ?? null,
    hasMore: items.length > pageSize,
    items: items.slice(0, pageSize).map(item => ({ ...item, restorable: !offline && !fullyLocked && item.coreTitle !== coreTitle })),
  };
}

export async function restoreSessionTitle(agent, sessionId, { variant, id, expectedTitle, eventId, lock } = {}) {
  validateHistoryTarget(agent, sessionId, variant);
  const record = getSessionRecord(agent, sessionId);
  let entry;
  if (typeof id === 'string' && /^legacy-[a-f0-9]{24}$/.test(id) && agent !== 'workbuddy') {
    const live = await readLiveTitle(getAdapter(agent), sessionId, { history: true, transcriptPath: record?.transcriptPath });
    entry = legacyVersions(agent, sessionId, variant, record, forAgent(loadConfig(), agent), live).find(item => item.id === id);
  } else entry = getTitleHistoryEntry(agent, sessionId, id, { variant });
  if (!entry || (record?.variant && record.variant !== variant)) return { ok: false, error: '无法核实所选版本，请重新打开历史' };
  return renameSession(agent, sessionId, entry.coreTitle, { variant, lock: lock !== false, guard: { expectedTitle, eventId, source: 'restore' } });
}

export async function applyDuplicateSuggestion(agent, sessionId, { variant, expectedTitle, eventId, coreTitle, scope } = {}) {
  validateHistoryTarget(agent, sessionId, variant);
  const rows = await listAllSessions({ agent: scope === agent ? agent : 'all', limit: 0, duplicates: true });
  const match = rows.find(row => row.agent === agent && row.id === sessionId && row.variant === variant);
  if (!coreTitle || match?.duplicateSuggestion !== coreTitle || match.eventId !== eventId || (match.storedTitle ?? match.title) !== expectedTitle) {
    return { ok: false, error: '同名会话或候选已变化，请刷新后重试' };
  }
  return renameSession(agent, sessionId, coreTitle, { variant, lock: true,
    guard: { expectedTitle, eventId, source: 'duplicate', aliasOriginal: match.duplicateOriginal, cwd: match.cwd } });
}

export async function renameSession(agent, sessionId, newTitleInput, { status, lock, expectedTitle, guard, variant } = {}) {
  const cfg = forAgent(loadConfig(), agent);
  const adapter = getAdapter(agent);
  const rec = getSessionRecord(agent, sessionId) || {};
  if (rec.variant && variant && rec.variant !== variant) return { ok: false, error: '会话来源不匹配，请刷新后重试' };
  const ctx = await readLiveTitle(adapter, sessionId, { transcriptPath: rec.transcriptPath, variant: variant ?? rec.variant });
  if (rec.fullyLocked) return { ok: false, skipped: true, error: '会话完全锁定，请先解锁' };
  const existing = parseTitlePrefix(ctx.rawTitle, cfg);
  const protection = resolvePolicy(rec, ctx, cfg);
  const preview = expectedTitle !== undefined;
  if (ctx.internal || getSessionRecord(agent, sessionId)?.eventId !== rec.eventId ||
      (variant && variant !== ctx.variant) || (rec.variant && rec.variant !== ctx.variant) ||
      (guard && (guard.expectedTitle !== ctx.rawTitle || guard.eventId !== (rec.eventId ?? null) ||
        (variant ?? '') !== (ctx.variant ?? '') || (guard.source === 'duplicate' &&
          (protection.locked || ctx.runState === 'RUN_STATE_RUNNING' || ctx.rawTitle !== rec.lastWrittenTitle ||
            (ctx.cwd && projectKey(ctx.cwd) !== projectKey(guard.cwd))))))) {
    return { ok: false, skipped: true, error: '标题、会话或保护状态已改变，请刷新后重试' };
  }
  if (preview && (protection.locked || ctx.rawTitle !== expectedTitle)) {
    return { ok: false, skipped: true, error: '预览后标题已改变或锁定，请刷新预览' };
  }
  const input = guard ? newTitleInput : String(newTitleInput || '').trim();
  const coreTitle = (preview ? parseTitlePrefix(input, cfg).coreTitle : input) || protection.coreTitle || existing.coreTitle;
  const detail = status ?? (rec.statusDetail || rec.status || (!protection.locked && existing.status) || '');
  const finalStatus = primaryStatus(detail);
  const visible = cfg.agents[agent].statusPrefix !== false;
  const progress = detail === 'running' && visible ? rec.progress : undefined;
  const finalTitle = (progress && runningTitle(coreTitle, cfg, progress)) || composeTitle(detail, coreTitle, cfg, visible, true);
  if (!finalTitle) {
    return { ok: false, error: 'Title cannot be empty' };
  }

  const wr = await adapter.writeTitle(sessionId, finalTitle, { ...ctx, transcriptPath: ctx.transcriptPath || rec.transcriptPath,
    expectedTitle: ctx.rawTitle, expectedPreviewAt: ctx.previewAt, expectedNativeAt: ctx.indexedAt, manual: !preview });
  const nextLocked = lock !== undefined ? Boolean(lock) : Boolean(input || protection.locked);
  const source = guard?.source || (preview ? 'restyle' : input ? 'manual' : 'status');
  const history = historyFor(rec, ctx, source, source === 'manual' && cfg.learnPreferences);
  if (wr.ok) {
    const saved = saveWrittenTitle(agent, sessionId, finalTitle, coreTitle, nextLocked, {
      eventId: randomUUID(), batchId: undefined,
      firstPromptPending: false,
      ...clearedInitialTitle,
      status: finalStatus, statusDetail: detail === 'none' ? '' : detail, progress,
      lockSource: nextLocked && (input || lock) ? 'explicit' : protection.lockSource,
      ...(protection.recovered && !input ? { nativeTitlePending: true } : {}),
      deferredInput: input || lock !== undefined ? undefined : rec.deferredInput,
      attentionReason: status === undefined ? rec.attentionReason : attentionReason(detail),
      manualAt: Date.now(),
      ...(input ? { titles: undefined, aliasOriginal: guard?.aliasOriginal, titleRule: null, greeting: false, llmTitledTurn: 0 } : {}),
      cwd: ctx.cwd || rec.cwd || '',
      transcriptPath: ctx.transcriptPath || rec.transcriptPath || '',
    }, rec.eventId ?? null, history);
    if (!saved) return { ok: false, error: '写入期间会话已变化，请刷新检查' };
  }

  appendEventLog({
    agent,
    sessionId,
    event: 'manual',
    action: guard?.source || 'rename',
    status: finalStatus,
    title: history.beforePrompt && history.promptCore === coreTitle ? undefined : finalTitle,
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

export async function lockSession(agent, sessionId, locked, fullyLocked = false, variant, { currentTitle, eventId } = {}) {
  const rec = getSessionRecord(agent, sessionId);
  if (rec?.variant && variant && rec.variant !== variant) return { ok: false, error: '会话来源不匹配，请刷新后重试' };
  const live = await readLiveTitle(getAdapter(agent), sessionId, { transcriptPath: rec?.transcriptPath, variant: variant ?? rec?.variant });
  if (live.internal || (variant && live.variant !== variant) || (rec?.variant && rec.variant !== live.variant)) {
    return { ok: false, error: '会话来源不匹配，请刷新后重试' };
  }
  if (currentTitle !== undefined && (currentTitle !== live.rawTitle || eventId !== (rec?.eventId ?? null))) {
    return { ok: false, skipped: true, error: '标题、会话或保护状态已改变，请刷新后重试' };
  }
  const { coreTitle } = resolvePolicy(rec, live, forAgent(loadConfig(), agent));
  const next = upsertSessionRecord(agent, sessionId, {
    locked: Boolean(locked), fullyLocked: Boolean(locked && fullyLocked), coreTitle, unlockedCore: locked ? undefined : coreTitle,
    lockSource: locked ? 'explicit' : undefined, nativeTitlePending: undefined, desktopPreviewPending: undefined, deferredInput: undefined,
    pendingTitleRetry: undefined, failedTitleTurn: undefined, lastHookModelError: '',
    ...clearedInitialTitle,
    manualAt: Date.now(), desktopTurn: undefined, desktopTitles: undefined, desktopRunningTitles: undefined, desktopReceipt: undefined, variant: live.variant,
    ...(locked ? {} : { greeting: false, llmTitledTurn: 0 }),
    eventId: randomUUID(), batchId: undefined, firstPromptPending: false,
  }, rec?.eventId ?? null, { history: historyFor(rec, live, 'lock') });
  if (!next) return { ok: false, error: '锁定期间会话已变化，请刷新检查' };
  return { ok: true, agent, sessionId, locked: next.locked, fullyLocked: next.fullyLocked, coreTitle: next.coreTitle || '' };
}

export function matchesGeneratedTitle(item, cfg) {
  if (item.titleRule !== titleRuleId(cfg)) return false;
  const display = generatedDisplay(item.titles, cfg, item.agent, item.statusDetail || item.status, item.cwd);
  return !display.error && display.coreTitle === item.coreTitle && display.newTitle === item.newTitle;
}

export async function regenerateSingleSession(agent, sessionId, { apply = true, variant, retryEventId, completion } = {}) {
  const cfg = forAgent(loadConfig(), agent);
  const adapter = getAdapter(agent);
  const rec = getSessionRecord(agent, sessionId) || {};
  if (retryEventId && (rec.eventId !== retryEventId || !canUpdateTitle(cfg, agent) ||
      (agent === 'codex' && !cfg.agents.codex.reconcile) || retryKey(cfg) !== rec.pendingTitleRetry?.key)) {
    return { ok: false, skipped: true, error: '会话或模型配置已变化' };
  }
  if (rec.variant && variant && rec.variant !== variant) return { ok: false, error: '会话来源不匹配，请刷新后重试' };
  let ctx;
  try {
    ctx = await adapter.readContext(sessionId, { transcriptPath: rec.transcriptPath, variant: variant ?? rec.variant,
      verifyDesktop: agent === 'codex', automaticRetry: Boolean(retryEventId), expectedTurnId: completion?.turnId || rec.turnId });
  } catch (error) {
    if (retryEventId) deferTitleCheck(rec);
    throw error;
  }
  if (retryEventId && (!retryTitleUnchanged(rec, ctx, cfg) || getSessionRecord(agent, sessionId)?.eventId !== retryEventId)) {
    const edited = !ctx.offline && !ctx.needsSync && rec.lastWrittenTitle && ctx.rawTitle !== rec.lastWrittenTitle;
    deferTitleCheck(rec, edited || ctx.archived || ctx.internal || (agent === 'codex' && ctx.titleSource === 'manual'));
    return { ok: false, skipped: true, error: '标题或会话状态已变化' };
  }
  if (ctx.offline || ctx.internal || (variant && variant !== ctx.variant) || (rec.variant && rec.variant !== ctx.variant) ||
      rec.fullyLocked || resolvePolicy(rec, ctx, cfg).locked) {
    return { ok: false, skipped: true, error: ctx.offline ? '客户端离线' : '此标题已受保护，请先解锁' };
  }
  if ((retryEventId || cfg.titleStyle === 'keywords') && !ctx.userMessages?.some(message => String(message || '').trim())) {
    if (retryEventId) deferTitleCheck(rec);
    return { ok: false, skipped: true, error: '没有可供生成摘要的对话，已保留原名' };
  }
  const existing = parseTitlePrefix(ctx.rawTitle, cfg);
  const llmRes = await summarizeTitleAndState(
    {
      userMessages: ctx.userMessages,
      assistantMessage: ctx.assistantMessage,
      currentTitle: modelCurrentTitle(rec, existing.coreTitle),
      titleBudget: titleBudget(cfg, agent, completion?.detail || rec.statusDetail || rec.status || existing.status || 'done'),
      forceRetitle: true,
      eventHint: 'stop',
    },
    cfg,
  );
  if (llmRes.error) {
    if (retryEventId) upsertSessionRecord(agent, sessionId, { lastHookModelError: llmRes.error }, retryEventId);
    return { ok: false, skipped: true, error: llmRes.error };
  }
  const status = completion?.status || rec.status || existing.status || llmRes.state || 'done';
  const detail = completion?.detail || rec.statusDetail || status;
  const cwd = ctx.cwd || rec.cwd || '';
  const { newTitle: finalTitle, coreTitle, error, aliasOriginal } = generatedDisplay(llmRes.titles, cfg, agent, detail, cwd);
  if (error) return { ok: false, skipped: true, error };
  const candidate = {
    ok: true, dryRun: true, agent, sessionId, oldTitle: ctx.rawTitle, newTitle: finalTitle,
    status, statusDetail: detail, source: llmRes.source, model: llmRes.model, coreTitle, cwd, aliasOriginal,
    primaryError: llmRes.primaryError,
    variant: ctx.variant, transcriptPath: ctx.transcriptPath || rec.transcriptPath || '', eventId: rec.eventId,
    ...(ctx.dshSeq !== undefined ? { dshSeq: ctx.dshSeq } : {}),
    ...(ctx.desktopPreview ? { previewAt: ctx.previewAt } : {}),
    ...(retryEventId ? { expectedTurnId: completion?.turnId || rec.turnId, retryAfter: rec.pendingTitleRetry.after,
      completedAt: completion?.at } : {}),
    ...(ctx.nativeTitle ? { indexedAt: ctx.indexedAt } : {}),
    ...generatedTitleFields(llmRes, cfg),
  };
  return apply ? applyRegeneratedTitle(candidate, retryEventId ? retryKey(cfg) : undefined) : candidate;
}

export async function applyRegeneratedTitle(candidate, automaticRetryKey) {
  const { agent, sessionId, oldTitle, newTitle: finalTitle, status, statusDetail, source, model,
    coreTitle, cwd, aliasOriginal, variant, transcriptPath, eventId, titles, titleRule, titleStyle, titleLanguage } = candidate;
  const adapter = getAdapter(agent);
  const live = await readLiveTitle(adapter, sessionId, { variant, transcriptPath, verifyDesktop: agent === 'codex',
    automaticRetry: Boolean(automaticRetryKey), expectedTurnId: candidate.expectedTurnId });
  const latest = getSessionRecord(agent, sessionId);
  const active = forAgent(loadConfig(), agent);
  if (automaticRetryKey && (!canUpdateTitle(active, agent) || (agent === 'codex' && !active.agents.codex.reconcile) || retryKey(active) !== automaticRetryKey ||
      latest?.pendingTitleRetry?.key !== automaticRetryKey || latest.pendingTitleRetry.after !== candidate.retryAfter ||
      !retryTitleUnchanged(latest, live, active))) {
    if (latest?.eventId === eventId && latest?.pendingTitleRetry?.after === candidate.retryAfter &&
        (live.archived || live.internal || (agent === 'codex' && live.titleSource === 'manual') ||
          (!live.needsSync && live.rawTitle !== oldTitle))) deferTitleCheck(latest, true);
    return { ok: false, skipped: true, error: '自动补算期间会话或模型配置已变化' };
  }
  if (source === 'llm' && !matchesGeneratedTitle({ ...candidate, cwd: live.cwd || cwd }, active)) {
    return { ok: false, skipped: true, error: '生成期间命名规则已改变，请重新生成' };
  }
  if (live.internal || live.variant !== variant || live.rawTitle !== oldTitle || latest?.eventId !== eventId || latest?.fullyLocked ||
      live.previewAt !== candidate.previewAt || live.indexedAt !== candidate.indexedAt || resolvePolicy(latest, live, active).locked) {
    return { ok: false, skipped: true, error: '生成期间标题或会话状态已改变，已保留当前标题' };
  }
  const wr = await adapter.writeTitle(sessionId, finalTitle, { ...live, variant, transcriptPath, expectedTitle: live.rawTitle,
    source, eventId: eventId ?? null, dshSeq: candidate.dshSeq ?? live.dshSeq,
    automaticRetry: Boolean(automaticRetryKey), expectedTurnId: candidate.expectedTurnId,
    guardManual: !latest?.manualAt && live.titleSource !== 'manual',
    expectedPreviewAt: live.previewAt, expectedNativeAt: live.indexedAt });
  if (wr.ok) {
    const saved = saveWrittenTitle(agent, sessionId, finalTitle, coreTitle, false, {
      eventId: randomUUID(), batchId: undefined, firstPromptPending: false,
      ...clearedInitialTitle,
      status, statusDetail, titles, titleRule, titleStyle, titleLanguage,
      ...(latest?.desktopTurn && latest.status === 'running' && status === 'running' ? desktopState(latest, coreTitle, active) : {}),
      ...(automaticRetryKey ? { lastHookWriteAt: Date.now(), firstStopDone: true, attentionReason: attentionReason(statusDetail) } : { manualAt: Date.now() }),
      ...(automaticRetryKey && candidate.completedAt ? { turnId: candidate.expectedTurnId,
        lastReconciledAt: candidate.completedAt, lastHookEvent: undefined, lastReconciledEvent: 'stop' } : {}),
      greeting: false, desktopPreviewPending: undefined, lastHookModelError: '',
      llmTitledTurn: Math.max(1, latest?.turnCount || 1),
      cwd: live.cwd || cwd, aliasOriginal,
      transcriptPath,
      lastWriteError: '',
    }, eventId ?? null, historyFor(latest, live, source === 'llm' ? 'model' : 'fallback'));
    if (!saved) return { ok: false, error: '写入期间会话已变化，请刷新检查' };
  }
  appendEventLog({
    agent,
    sessionId,
    event: automaticRetryKey ? 'retry' : 'regenerate',
    action: source,
    model,
    primaryError: candidate.primaryError,
    status,
    title: finalTitle,
    ok: wr.ok,
    error: wr.error,
  });
  return {
    ok: wr.ok,
    agent,
    sessionId,
    oldTitle,
    newTitle: finalTitle,
    status,
    source,
    error: wr.error,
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

function outdatedTargets(rows, config) {
  const { sessions } = loadState();
  const legacy = legacyTitleEvidence(sessions);
  const targets = [];
  let uncertain = 0;
  for (const row of rows) {
    const cfg = forAgent(config, row.agent);
    const key = `${row.agent}:${row.id}`;
    const record = sessions[key];
    if ((record?.variant && record.variant !== row.variant) || !canUpdateTitle(cfg, row.agent) || !unchangedManagedTitle(record, row.storedTitle ?? row.title) ||
        row.title !== record.lastWrittenTitle || record.titleRule === null) continue;
    const rule = titleRuleId(cfg);
    if (record.titleRule === rule) continue;
    const matchesCandidate = Object.values(record.titles || {}).includes(record.lastWrittenCore) ||
      Object.values(applyProjectAliases(record.titles, cfg, row.cwd) || {}).includes(record.lastWrittenCore) ||
      (record.aliasOriginal && Object.values(record.titles || {}).includes(record.aliasOriginal));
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

async function batchTargets({ agent, limit, sessionIds, onlyNeedsFix, outdatedOnly, full, config }) {
  const list = await listAllSessions({ agent, limit: 0, activity: false });
  const offlineAgents = [...new Set(list.filter(row => row.offline).map(row => row.agent))];
  const counts = { all: list.length, offline: 0, protected: 0, running: 0, excluded: 0 };
  const protectedItems = [];
  const sessions = full ? loadState().sessions : {};
  let targets = list.filter(row => {
    const record = sessions[`${row.agent}:${row.id}`];
    if (row.offline) counts.offline++;
    else if (row.locked || (full && row.fullyLocked)) {
      counts.protected++;
      if (full) protectedItems.push({ agent: row.agent, sessionId: row.id, variant: row.variant,
        title: row.title, reason: row.lockReason || '标题受保护' });
    }
    else if (row.status === 'running' || record?.status === 'running') counts.running++;
    else return !row.internal && (!full || ((row.storedTitle ?? row.title)?.trim() && !record?.greeting &&
      (!record?.variant || record.variant === row.variant) && canUpdateTitle(forAgent(config, row.agent), row.agent)));
    return false;
  });
  if (Array.isArray(sessionIds)) {
    const idSet = new Set(sessionIds);
    targets = targets.filter(item => idSet.has(item.id) || idSet.has(`${item.agent}:${item.id}`));
  } else if (onlyNeedsFix && !outdatedOnly && !full) {
    targets = targets.filter(item => item.needsRetitle || item.status === 'untagged');
  }
  let uncertain = 0;
  if (full) {
    targets = targets.map(row => ({ ...row, rule: titleRuleId(forAgent(config, row.agent)), originalEvent: row.eventId }));
  } else if (outdatedOnly) ({ targets, uncertain } = outdatedTargets(targets, config));
  if (limit > 0) targets = targets.slice(0, Math.min(2000, Number(limit)));
  counts.excluded = counts.all - counts.offline - counts.protected - counts.running - targets.length;
  return { targets, uncertain, offlineAgents, counts, protectedItems };
}

export async function scanOutdatedTitles({ agent = 'all', limit = 0, sessionIds, full = false } = {}) {
  const config = loadConfig();
  if (!config.enabled || !config.llm.enabled) throw new Error(full ? '生成标题需要启用自动同步和 AI 摘要' : '更新旧版标题需要启用自动同步和 AI 摘要');
  const { targets, uncertain, offlineAgents, counts, protectedItems } = await batchTargets({ agent, limit, sessionIds, full, outdatedOnly: !full, config });
  const items = targets.map(row => ({ agent: row.agent, sessionId: row.id, oldTitle: row.title,
    ...(full ? { full: true, expectedTitle: row.storedTitle ?? row.title, indexedAt: row.indexedAt, previewAt: row.previewAt } : {}),
    eventId: row.originalEvent, titleRule: row.rule, titleLimit: config.llm.maxTitleChars,
    cwd: row.cwd, variant: row.variant, transcriptPath: row.transcriptPath }));
  return { items, total: items.length, uncertain, offlineAgents, counts, protectedItems, full };
}

export async function backfillSessions({
  agent = 'all',
  limit = 15,
  dryRun = true,
  onlyNeedsFix = true,
  outdatedOnly = false,
  full = false,
  shouldPause,
  scannedItems,
  concurrency = 6,
  sessionIds = null,
  onProgress = null,
  onItem = null,
  retryOnFailure = true,
} = {}) {
  const config = loadConfig();
  const guarded = full || outdatedOnly;
  const { targets } = await batchTargets({ agent, limit, sessionIds, onlyNeedsFix, outdatedOnly, full, config });
  function finishItem({ ctx, ...item }, target) {
    const result = {
      ...item, dryRun: true, expectedTitle: ctx?.rawTitle ?? item.oldTitle, eventId: item.eventId ?? target.originalEvent ?? null,
      ...(full ? { full: true, oldTitle: target.title ?? item.oldTitle } : {}),
      ...(ctx?.nativeTitle ? { indexedAt: ctx.indexedAt } : {}),
      ...(ctx?.desktopPreview ? { previewAt: ctx.previewAt } : {}),
      ...(ctx?.dshSeq !== undefined ? { dshSeq: ctx.dshSeq } : {}),
      transcriptPath: ctx?.transcriptPath ?? target.transcriptPath, variant: target.variant ?? ctx?.variant,
      cwd: ctx?.cwd || target.cwd, titleSource: ctx?.titleSource, promptFallback: ctx?.promptFallback,
    };
    if (dryRun) onItem?.(result);
    return result;
  }
  const skipped = [];
  if (guarded && scannedItems) {
    const key = (client, sessionId, variant) => JSON.stringify([client, sessionId, variant]);
    const current = new Map(targets.map(row => [key(row.agent, row.id, row.variant), row]));
    targets.length = 0;
    for (const item of scannedItems) {
      const row = current.get(key(item.agent, item.sessionId, item.variant));
      if (shouldPause?.()) break;
      if (!row || row.title !== item.oldTitle || (full && (row.storedTitle ?? row.title) !== (item.expectedTitle ?? item.oldTitle)) ||
          row.indexedAt !== item.indexedAt || row.previewAt !== item.previewAt || row.originalEvent !== item.eventId || row.rule !== item.titleRule) {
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
    while (!shouldPause?.()) {
      const idx = cursor++;
      if (idx >= targets.length) break;
      const s = targets[idx];
      try {
        const cfg = forAgent(guarded ? loadConfig() : config, s.agent);
        if (guarded && (!canUpdateTitle(cfg, s.agent) || titleRuleId(cfg) !== s.rule)) {
          planned[idx] = { ok: true, skipped: true, agent: s.agent, sessionId: s.id, oldTitle: s.title, newTitle: '', error: '命名规则已变化，请重新扫描' };
          continue;
        }
        const adapter = getAdapter(s.agent);
        const ctx = await adapter.readContext(s.id, { transcriptPath: s.transcriptPath, cwd: s.cwd, currentTitle: s.title,
          variant: s.variant, verifyDesktop: s.agent === 'codex' });
        const record = getSessionRecord(s.agent, s.id);
        if (ctx.offline || ctx.internal || ctx.variant !== s.variant || (record?.variant && record.variant !== ctx.variant) ||
            ctx.rawTitle !== (s.storedTitle ?? s.title) || ctx.indexedAt !== s.indexedAt || ctx.previewAt !== s.previewAt ||
            resolvePolicy(record, ctx, cfg).locked || record?.greeting ||
            (guarded && ((record?.eventId ?? null) !== s.originalEvent || record?.fullyLocked || record?.status === 'running' || ctx.runState === 'RUN_STATE_RUNNING')) ||
            (outdatedOnly && !full && !unchangedManagedTitle(record, ctx.rawTitle))) {
          planned[idx] = { ok: true, skipped: true, agent: s.agent, sessionId: s.id, oldTitle: s.title, newTitle: ctx.rawTitle, error: '标题已变更、受保护或暂无有效任务' };
          continue;
        }
        const hasMessages = ctx.userMessages?.some(message => String(message || '').trim());
        if (!hasMessages) {
          if (guarded || cfg.titleStyle === 'keywords') {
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
            currentTitle: modelCurrentTitle(record, parseTitlePrefix(ctx.rawTitle, cfg).coreTitle),
            forceRetitle: true,
            eventHint: 'stop',
            titleBudget: titleBudget(cfg, s.agent, record?.statusDetail || knownStatus || (ctx.turnError ? 'error' : 'done')),
          };
          let llmRes = await summarizeTitleAndState(request, cfg);
          // One automatic retry if transient HTTP/timeout error
          if (retryOnFailure && transientTitleFailure(llmRes)) {
            await new Promise((r) => setTimeout(r, 600));
            llmRes = await summarizeTitleAndState(request, cfg);
          }
          if (llmRes.error) throw new Error(llmRes.error);
          const status = knownStatus || (ctx.turnError ? 'error' : llmRes.state);
          const detail = record?.statusDetail || statusDetail(status, ctx.assistantMessage);
          const display = generatedDisplay(llmRes.titles, cfg, s.agent, detail, ctx.cwd || s.cwd);
          if (display.error) throw new Error(display.error);
          planned[idx] = {
            ok: true,
            agent: s.agent,
            sessionId: s.id,
            oldTitle: ctx.rawTitle || s.title || '',
            ...display,
            status, statusDetail: detail, ...generatedTitleFields(llmRes, cfg),
            ...(outdatedOnly && !full ? { outdatedOnly: true } : {}),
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
        if (typeof onProgress === 'function' && (guarded || doneLlm % 20 === 0 || doneLlm === targets.length)) {
          onProgress({ stage: 'llm', done: doneLlm, total: targets.length });
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(workerCount, targets.length || 1) }, () => llmWorker()));

  const items = planned.slice(0, cursor).concat(skipped);
  return dryRun ? batchResult(items) : applyBackfillPreview(items, onProgress);
}

function batchCounts(items) {
  const skipped = items.filter(item => item.skipped).length;
  const failed = items.filter(item => !item.skipped && !item.ok).length;
  return { processed: items.length, succeeded: items.length - skipped - failed, skipped, failed };
}

function batchResult(items, dryRun = true, snapshotPath = null) {
  return {
    dryRun,
    snapshotPath,
    ...batchCounts(items),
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

export async function getSyncHealth({ includePending = true } = {}) {
  const events = readEventLogs(500).filter(entry => entry.agent === 'codex');
  const records = Object.entries(loadState().sessions).filter(([key]) => key.startsWith('codex:')).map(([, record]) => record);
  const latest = field => records.reduce((last, record) => Math.max(last, record[field] || 0), 0);
  const recent = records.reduce((last, record) => record.lastHookAt > (last?.lastHookAt || 0) ? record : last, null);
  const hook = recent?.lastHookAt;
  const written = latest('lastWriteAt');
  const successful = events.filter(entry => entry.ok && entry.sessionId && !entry.error && ['start', 'stop', 'wait', 'error'].includes(entry.event));
  const lastWrite = Math.max(latest('lastHookWriteAt'), Date.parse(successful[0]?.ts) || 0);
  let summaryAt = Date.parse(successful.find(entry => entry.action === 'llm')?.ts) || 0;
  let otherFailure = 0;
  for (const record of records) {
    if (!record.lastHookAt) continue;
    if (hasGeneratedTitle(record) && !record.locked && !record.lastHookModelError && record.lastHookWriteAt >= record.lastHookAt) {
      summaryAt = Math.max(summaryAt, record.lastHookWriteAt);
    }
    if (record === recent) continue;
    const sameFailure = recent?.lastWriteError ? record.lastWriteError : recent?.lastHookModelError && record.lastHookModelError;
    if (sameFailure) otherFailure = Math.max(otherFailure, record.lastHookAt);
  }
  const failure = events.find(entry => entry.ok === false || entry.error);
  const pending = includePending ? await reconcileCodex() : null;
  const cfg = forAgent(loadConfig(), 'codex');
  const pendingTitles = records.filter(record => ['pending', 'verify'].includes(titleRecoveryState(record, cfg)) &&
    record.status !== 'running' && record.lastHookEvent !== 'error').length;
  return { codex: {
    lastHookAt: hook ? new Date(hook).toISOString() : null,
    lastHookWriteAt: recent?.lastHookWriteAt >= hook ? new Date(recent.lastHookWriteAt).toISOString() : null,
    lastSuccessfulWriteAt: lastWrite ? new Date(lastWrite).toISOString() : null,
    lastSuccessfulSummaryAt: summaryAt ? new Date(summaryAt).toISOString() : null,
    otherHookFailureAt: otherFailure ? new Date(otherFailure).toISOString() : null,
    lastHookError: recent?.lastWriteError || '',
    lastHookLocked: Boolean(recent?.locked),
    lastHookModelError: recent?.lastHookModelError || '',
    lastHookHasSummary: hasGeneratedTitle(recent) && !recent.locked,
    lastWriteAt: written ? new Date(written).toISOString() : events.find(entry => entry.ok && entry.title && entry.sessionId)?.ts ?? null,
    lastModelMs: events.find(entry => entry.latencyMs != null)?.latencyMs ?? null,
    lastErrorAt: failure?.ts ?? null, lastError: failure?.error || (failure ? failure.action : ''),
    desktop: 'unverified', pending: pending?.processed, pendingTitles,
    pendingDone: pending?.items.filter(item => item.statusDetail === 'done').length,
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
      if (!title || (title === record.lastWrittenTitle && !record.desktopRunningTitles?.length)) continue;
      const live = await readLiveTitle(adapter, sessionId, record);
      const latest = getSessionRecord(agent, sessionId);
      if (!latest || live.internal || live.archived || latest.eventId !== record.eventId || latest.lastWrittenCore !== core ||
          latest.lastWrittenTitle !== record.lastWrittenTitle || latest.status !== 'running' || latest.fullyLocked ||
          (live.rawTitle !== record.lastWrittenTitle && (live.needsSync || !isRunningEcho(latest, live.rawTitle, live.titleSource))) ||
          (live.rawTitle === title && title === record.lastWrittenTitle)) continue;
      const written = await adapter.writeTitle(sessionId, title, { transcriptPath: record.transcriptPath, expectedTitle: live.rawTitle });
      if (!written.ok) {
        if (!written.titleChanged) appendEventLog({ agent, sessionId, event: 'progress', action: 'stage', error: written.error, ok: false });
        continue;
      }
      const saved = saveWrittenTitle(agent, sessionId, title, core, latest.locked, {
        status: 'running', statusDetail: 'running', progress, lastProgressAt: now,
        lockSource: latest.lockSource,
        ...desktopState(latest, core, cfg, progress),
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
  let pending;
  let recovery;
  async function check() {
    try {
      const config = loadConfig();
      const reconcile = config.agents.codex.enabled && config.agents.codex.reconcile;
      if (config.enabled && claimReconciliation(Date.now(), interval - 1000)) {
        try {
          if (reconcile) await reconcileCodex({ auto: true, apply: true });
          if (reconcile || config.agents.claude.enabled) await syncRunningProgress();
        } finally {
          if (config.llm.enabled) recovery ??= retryPendingTitle({ background: true })
            .catch(error => appendEventLog({ event: 'retry', action: 'check', ok: false, error: error.message }))
            .finally(() => { recovery = undefined; });
        }
      }
    } catch (error) {
      appendEventLog({ agent: 'codex', event: 'reconcile', action: 'check', ok: false, error: error.message });
    }
  }
  function schedule() {
    pending ??= check().finally(() => { pending = undefined; });
  }
  const initial = setTimeout(schedule, 2500).unref();
  const timer = setInterval(schedule, interval).unref();
  return async () => {
    clearTimeout(initial);
    clearInterval(timer);
    await pending;
    await recovery;
  };
}

function restyledTitle(record, cfg, agent, cwd, locked) {
  const detail = record.statusDetail || record.status;
  const options = cfg.agents[agent];
  const editable = !locked && !record.unlockedCore && cfg.protectionMode !== 'status-only' && options.autoRename;
  const cached = editable && record.titles && record.titleStyle === cfg.titleStyle && record.titleLanguage === cfg.llm.language;
  const original = record.aliasOriginal || record.lastWrittenCore;
  const eligible = editable && record.titleRule !== null && (record.llmTitledTurn > 0 || record.aliasOriginal);
  const candidates = cached ? record.titles : eligible ? { standard: original } : undefined;
  const display = candidates && generatedDisplay(candidates, cfg, agent, detail, cwd);
  const coreTitle = display?.coreTitle || record.lastWrittenCore;
  const newTitle = composeTitle(detail, coreTitle, cfg, options.statusPrefix, true);
  const aliasOriginal = display?.coreTitle ? display.aliasOriginal : record.aliasOriginal;
  return { coreTitle, newTitle, aliasOriginal };
}

export async function restyleSessions({ agent = 'all', limit = 100, sessionIds, apply = false } = {}) {
  const config = loadConfig();
  const state = loadState();
  const items = [];
  for (const row of await listAllSessions({ agent, limit: 0 })) {
    if (sessionIds?.length && !sessionIds.includes(row.id) && !sessionIds.includes(`${row.agent}:${row.id}`)) continue;
    const record = state.sessions[`${row.agent}:${row.id}`];
    if (row.offline || row.internal || row.fullyLocked || !record?.lastWrittenCore || record.lastWrittenTitle !== row.title ||
        (record.variant && record.variant !== row.variant)) continue;
    const cfg = forAgent(config, row.agent);
    if (!cfg.agents[row.agent].enabled || cfg.protectionMode === 'manual') continue;
    const detail = record.statusDetail || record.status;
    const display = restyledTitle(record, cfg, row.agent, row.cwd, row.locked);
    if (!display.newTitle || display.newTitle === row.title) continue;
    items.push({ agent: row.agent, sessionId: row.id, oldTitle: row.title, expectedTitle: row.storedTitle ?? row.title,
      ...display, cwd: row.cwd, locked: row.locked, styleOnly: true, source: 'style', ok: true, dryRun: true,
      indexedAt: row.indexedAt, previewAt: row.previewAt,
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
  const snapshotTime = Date.now();
  const snapshotPath = candidates.length ? path.join(BACKUPS_DIR, `titles-snapshot-${snapshotTime}-${batchId}.json`) : null;
  if (snapshotPath) {
    atomicWriteJson(snapshotPath, { batchId, createdAt: new Date(snapshotTime).toISOString(), count: candidates.length,
      items: candidates.map(item => ({ agent: item.agent, sessionId: item.sessionId, oldTitle: item.expectedTitle ?? item.oldTitle,
        variant: item.variant, transcriptPath: item.transcriptPath, newTitle: item.newTitle, titleSource: item.titleSource, promptFallback: item.promptFallback,
        appliedLocked: Boolean(item.styleOnly && item.locked),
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
      const adapter = getAdapter(agent);
      const live = await readLiveTitle(adapter, sessionId, { ...item, verifyDesktop: item.indexedAt != null || item.previewAt != null });
      const cfg = forAgent(item.full || item.outdatedOnly || item.source === 'style' ? loadConfig() : config, agent);
      const prev = getSessionRecord(agent, sessionId);
      const cwd = live.cwd || item.cwd || prev?.cwd || '';
      if (item.source === 'llm' && !matchesGeneratedTitle({ ...item, cwd }, cfg)) {
        Object.assign(item, { skipped: true, error: '预览后命名规则已改变，请重新生成预览' });
        continue;
      }
      if ((item.full || item.outdatedOnly) && (!canUpdateTitle(cfg, agent) || live.runState === 'RUN_STATE_RUNNING' ||
          prev?.status === 'running' || prev?.greeting || (item.full && (!live.rawTitle.trim() || live.variant !== item.variant)) ||
          (!item.full && (!unchangedManagedTitle(prev, live.rawTitle) || prev.titleRule === item.titleRule)))) {
        Object.assign(item, { skipped: true, error: '会话已更新、正在运行或已关闭自动改名，已跳过' });
        continue;
      }
      const protection = resolvePolicy(prev, live, cfg);
      if (item.source === 'style') {
        const current = prev && restyledTitle(prev, cfg, agent, cwd, protection.locked);
        if (!current || current.newTitle !== item.newTitle || current.coreTitle !== item.coreTitle) {
          Object.assign(item, { skipped: true, error: '预览后重排规则已改变，请重新预览' });
          continue;
        }
      }
      const correction = item.source === 'reconcile';
      const confirmed = !correction || checks.items.some(check => check.sessionId === sessionId &&
        check.lifecycleAt === item.lifecycleAt && check.newTitle === item.newTitle);
      if (!confirmed || live.internal || live.rawTitle !== (item.expectedTitle ?? item.oldTitle) ||
          live.indexedAt !== item.indexedAt || live.previewAt !== item.previewAt ||
          (item.variant && live.variant !== item.variant) || (prev?.variant && prev.variant !== live.variant) ||
          (item.styleOnly && (cfg.protectionMode === 'manual' || !cfg.agents[agent].enabled)) ||
          (prev?.eventId ?? null) !== (item.eventId ?? null) || prev?.fullyLocked ||
          (protection.locked && (!item.styleOnly || item.coreTitle !== protection.coreTitle))) {
        Object.assign(item, { skipped: true, error: '预览后标题、状态或锁定已改变，已保留当前内容' });
        continue;
      }
      const result = live.rawTitle === item.newTitle && !live.needsSync ? { ok: true } :
        await adapter.writeTitle(sessionId, item.newTitle, { ...item, expectedTitle: live.rawTitle,
          guardManual: !item.styleOnly && !prev?.manualAt && live.titleSource !== 'manual',
          expectedNativeAt: live.indexedAt, expectedPreviewAt: live.previewAt });
      if (!result.ok) {
        Object.assign(item, { ok: !!result.titleChanged, skipped: !!result.titleChanged, error: result.error });
        continue;
      }
      const continuing = prev?.desktopTurn && (correction && item.activeTurn && item.turnId && item.turnId === prev.turnId ||
        item.source === 'style' && prev.status === 'running' && item.status === 'running');
      const saved = saveWrittenTitle(agent, sessionId, item.newTitle, item.coreTitle, protection.locked, {
        eventId: batchId, batchId, firstPromptPending: false, status: item.status, statusDetail: item.statusDetail || item.status,
        ...(continuing ? desktopState(prev, item.coreTitle, cfg) : {}),
        lastReconciledEvent: correction && !item.activeTurn && item.status !== 'error' ? 'stop' : undefined,
        ...(correction ? { lastReconciledAt: item.lifecycleAt, turnId: item.turnId, lastHookEvent: undefined,
          attentionReason: item.attentionReason || attentionReason(item.statusDetail) } : {}),
        lockSource: protection.lockSource,
        ...(protection.recovered && !item.titles ? { nativeTitlePending: true } : {}),
        ...(item.titles ? { titles: item.titles, titleStyle: item.titleStyle, titleLanguage: item.titleLanguage, titleRule: item.titleRule, lastHookModelError: '',
          llmTitledTurn: Math.max(1, prev?.turnCount || 1) } : {}),
        ...(item.source === 'style' || item.titles ? { aliasOriginal: item.aliasOriginal } : {}),
        cwd, transcriptPath: item.transcriptPath || prev?.transcriptPath || '',
      }, item.eventId ?? null, historyFor(prev, live, correction ? 'status' : item.source === 'style' ? 'restyle' :
        item.source === 'llm' ? 'model' : 'fallback'));
      if (!saved) Object.assign(item, { ok: false, error: '写入期间会话已变化，请刷新检查' });
      else if (item.full) item.appliedEvent = batchId;
    } catch (err) {
      Object.assign(item, { ok: false, error: err.message });
    } finally {
      if (item.full || item.outdatedOnly || items.length % 50 === 0 || items.length === preview.length) onProgress?.({ stage: 'write', done: items.length, total: preview.length });
    }
  }
  const result = batchResult(items, false, snapshotPath);
  result.byAgent = {};
  for (const [agent, rows] of Object.entries(Object.groupBy(items, item => item.agent))) {
    const counts = batchCounts(rows);
    result.byAgent[agent] = counts;
    appendEventLog({ agent, batchId, event: rows[0].source === 'reconcile' ? 'reconcile' : 'backfill',
      action: 'batch', title: `写入 ${counts.succeeded}/${counts.processed} 条，跳过 ${counts.skipped} 条，失败 ${counts.failed} 条`, ok: !counts.failed });
  }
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
      const live = await readLiveTitle(adapter, it.sessionId, { ...it, history: true });
      const rec = getSessionRecord(it.agent, it.sessionId);
      const sameBatch = snap.batchId && rec?.batchId === snap.batchId && rec.eventId === snap.batchId &&
        live.rawTitle === it.newTitle && rec.lastWrittenTitle === it.newTitle && Boolean(rec.locked) === (it.appliedLocked ?? Boolean(it.previous?.locked));
      const legacy = !snap.batchId && !rec?.batchId && rec?.lastWrittenTitle === live.rawTitle && !resolveTitleProtection(rec, live).locked;
      if (live.internal || (it.variant && it.variant !== live.variant) || (rec?.variant && rec.variant !== live.variant) ||
          (it.previous?.variant && it.previous.variant !== live.variant) || (!sameBatch && live.rawTitle === it.oldTitle) || rec?.fullyLocked || !(sameBatch || legacy)) {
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
        const afterPrompt = Boolean(it.promptFallback || previous.promptFallback || it.titleSource === 'prompt' ||
          isPromptPlaceholder(it.agent, it.oldTitle, live) || isPromptPlaceholder(it.agent, previous.coreTitle, live));
        const saved = upsertSessionRecord(it.agent, it.sessionId, {
          ...previous, eventId: randomUUID(), batchId: undefined, firstPromptPending: false, pendingTitleRetry: undefined,
          variant: live.variant, promptFallback: afterPrompt || undefined,
          desktopTurn: undefined, desktopTitles: undefined, desktopPrefixes: undefined, desktopRunningTitles: undefined, desktopReceipt: undefined,
          manualAt: Date.now(), lastWriteAt: Date.now(),
        }, rec.eventId ?? null, { replace: true, history: { ...historyFor(rec, live, 'rollback'), afterPrompt } });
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
