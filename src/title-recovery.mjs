import { forAgent, loadState, projectKey, upsertSessionRecord } from './config.mjs';
import { codexOutcome, confirmedDesktopStop, readLifecycle } from './adapters/codex-rollout.mjs';
import { readTitle } from './adapters/codex.mjs';
import { titleRuleId } from './llm.mjs';
import { canUpdateTitle, hasManualLock, promptHash, resolvePolicy } from './title-policy.mjs';

const MINUTE = 60000;
const MAX_AGE = 24 * 60 * MINUTE;
const MAX_ATTEMPTS = 3;

export function retryKey(cfg) {
  return promptHash(JSON.stringify([cfg.llm.baseUrl, titleRuleId(cfg)]));
}

export function pendingFirstTitle(previous, cfg, { turnCount, event, greeting, locked, verifySource }) {
  if (!canUpdateTitle(cfg, cfg.agent) || greeting || previous?.manualAt || previous?.llmTitledTurn || previous?.titles ||
      (locked && !verifySource)) return;
  const previousRetry = previous?.pendingTitleRetry;
  if (event !== 'start' && event !== 'stop') return previousRetry;
  if (turnCount !== 1 && !previousRetry && !verifySource && !previous?.lastHookModelError) return;
  const key = retryKey(cfg);
  const retry = previousRetry?.key === key ? previousRetry : { key, attempts: 0, after: 0 };
  if (event === 'stop' && previous?.failedTitleTurn === turnCount && /HTTP (?:401|403)/.test(previous.lastHookModelError)) {
    return retry;
  }
  const timeout = Math.max(3000, Math.min(MINUTE, Number(cfg.llm.timeoutMs) || 15000));
  return { ...retry, workerUntil: Date.now() + 15000 + timeout * 3 };
}

export function failedFirstTitle(record, cfg) {
  const key = retryKey(cfg);
  const old = record.pendingTitleRetry;
  const retry = old?.key === key ? old : { key, attempts: 0, after: 0 };
  return { ...retry, workerUntil: undefined, failedAt: retry.failedAt || Date.now() };
}

function needsStopEvidence(record) {
  return record.agent === 'codex' && ['start', 'wait', 'error'].includes(record.lastHookEvent) && record.turnId && record.transcriptPath;
}

function legacyDesktopLock(record) {
  return record.agent === 'codex' && record.locked && record.lockSource === 'unknown' && record.turnId &&
    record.lastHookEvent === 'stop' && record.lastWrittenTitle && record.lastWrittenCore === record.coreTitle &&
    record.sourceCheckedEvent !== record.eventId;
}

function retryFor(record, cfg) {
  return record.pendingTitleRetry || (legacyDesktopLock(record) ? { key: retryKey(cfg), attempts: 0, after: 0 } : undefined);
}

function missedCompletion(record, now, desktopSync) {
  try {
    const latest = readLifecycle(record.transcriptPath, record.lastHookAt);
    if (!latest?.completed || !latest.turnId || latest.at > now - 5000) return;
    if (record.lastHookEvent === 'error') {
      if (record.statusDetail !== 'interrupted' || latest.turnId === record.turnId ||
          !(latest.startedAt > record.lastHookAt && latest.startedAt <= latest.at)) return;
    } else if (latest.turnId !== record.turnId) return;
    const desktop = desktopSync && latest.desktopWrite && confirmedDesktopStop(record, {
      ...readTitle(record.sessionId, { verifyDesktop: true }), ...latest, sessionId: record.sessionId,
    });
    const { status, statusDetail } = desktop || codexOutcome(latest);
    return { status, detail: statusDetail, turnId: latest.turnId, at: latest.at };
  } catch {
    return;
  }
}

function eligible(record, now) {
  if (!record.eventId || record.llmTitledTurn || record.titles || record.manualAt ||
      record.greeting || record.unlockedCore || hasManualLock(record) ||
      !(record.lastHookAt >= now - MAX_AGE && record.lastHookAt <= now)) return false;
  const reconciled = record.agent === 'codex' && record.lastReconciledEvent === 'stop' && !record.lastHookEvent &&
    record.lastReconciledAt >= record.lastHookAt && record.eventId === record.batchId;
  if (record.batchId && !reconciled) return false;
  if (!reconciled && !needsStopEvidence(record) && (record.lastHookEvent !== 'stop' || record.status === 'running')) return false;
  if (record.locked && !record.deferredInput && !(record.agent === 'codex' && ['unknown', 'pending'].includes(record.lockSource))) return false;
  return record.agent === 'codex' || (record.lastWrittenTitle && record.coreTitle === record.lastWrittenCore);
}

export function titleRecoveryState(record, cfg, now = Date.now()) {
  if (!record || !eligible(record, now) || !canUpdateTitle(cfg, record.agent) ||
      (record.agent === 'codex' && !cfg.agents.codex.reconcile)) return;
  const retry = retryFor(record, cfg);
  if (!retry || retryKey(cfg) !== retry.key) return;
  if (retry.attempts >= MAX_ATTEMPTS) return 'exhausted';
  return record.locked ? 'verify' : 'pending';
}

function retryDelay(attempts) {
  return (attempts === 1 ? 5 : 60) * MINUTE;
}

export function claimPendingTitle(config, { background = false } = {}) {
  const now = Date.now();
  const candidates = Object.values(loadState().sessions).filter(record => {
    const retry = record.pendingTitleRetry;
    if (!retry) return background && legacyDesktopLock(record) && record.lastHookAt <= now - MINUTE && eligible(record, now);
    return retry.after <= now && !(retry.workerUntil > now) &&
      (!background || now >= Math.max(record.lastHookAt, retry.failedAt || 0) + MINUTE);
  });
  for (const record of candidates.sort((first, second) => first.lastHookAt - second.lastHookAt)) {
    const { agent, sessionId, eventId } = record;
    const cfg = forAgent(config, agent);
    const state = titleRecoveryState(record, cfg, now);
    if (!state || state === 'exhausted') continue;
    const retry = retryFor(record, cfg);
    const missingStop = needsStopEvidence(record);
    const completion = missingStop && missedCompletion(record, now, cfg.agents.codex.desktopSync);
    if (missingStop && !completion) continue;
    const attempts = retry.attempts + 1;
    const claimed = upsertSessionRecord(agent, sessionId, {
      pendingTitleRetry: { ...retry, attempts, after: now + retryDelay(attempts) },
    }, eventId, { guard: latest => {
      const current = retryFor(latest, cfg);
      return eligible(latest, now) && current?.after === retry.after && current.workerUntil === retry.workerUntil &&
        current.key === retry.key && current.attempts === retry.attempts;
    } });
    if (claimed) return { ...claimed, completion };
  }
}

export function delayFailedRetry(record) {
  const retry = record.pendingTitleRetry;
  const failedAt = Date.now();
  return upsertSessionRecord(record.agent, record.sessionId, {
    pendingTitleRetry: { ...retry, failedAt, after: failedAt + retryDelay(retry.attempts) },
  }, record.eventId, { guard: latest => latest.pendingTitleRetry?.after === retry.after &&
    latest.pendingTitleRetry.attempts === retry.attempts });
}

export function deferTitleCheck(record, cancel = false) {
  const retry = record.pendingTitleRetry;
  const checks = (retry.checks || 0) + 1;
  const delay = checks === 1 ? MINUTE : checks === 2 ? 5 * MINUTE : 60 * MINUTE;
  const pendingTitleRetry = cancel || checks >= 6 ? undefined : {
    ...retry, checks, attempts: retry.attempts - 1, after: Date.now() + delay,
  };
  const exhausted = !pendingTitleRetry && record.lockSource === 'pending';
  upsertSessionRecord(record.agent, record.sessionId, { pendingTitleRetry, ...(exhausted ? { lockSource: 'unknown' } : {}),
    ...(!pendingTitleRetry && record.agent === 'codex' ? { sourceCheckedEvent: record.eventId } : {}) }, record.eventId, {
    guard: latest => latest.pendingTitleRetry?.after === retry.after,
  });
}

export function retryTitleUnchanged(record, live, cfg) {
  if (!record?.pendingTitleRetry || !eligible(record, Date.now()) || live.offline || live.internal || live.archived || live.needsSync || live.retryBlocked ||
      live.runState === 'RUN_STATE_RUNNING' || (live.cwd && record.cwd && projectKey(live.cwd) !== projectKey(record.cwd))) return false;
  if (record.agent === 'codex' && live.titleSource === 'manual') return false;
  if (record.lastWrittenTitle && record.lastWrittenTitle !== live.rawTitle) return false;
  if (!record.locked && record.lastWrittenTitle && record.lastWrittenCore && record.coreTitle === record.lastWrittenCore) return true;
  const verified = record.agent === 'codex' && live.titleSource === 'automatic' && (live.desktopPreview || live.nativeTitle);
  if (!verified && !record.deferredInput) return false;
  return !resolvePolicy(record, live, cfg).locked;
}
