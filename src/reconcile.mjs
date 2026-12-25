import { forAgent, loadConfig, loadState } from './config.mjs';
import { listLifecycle } from './adapters/codex.mjs';
import { confirmedDesktopStop } from './adapters/codex-rollout.mjs';
import { composeTitle, heuristicInferFinalState, isRunningEcho, statusDetail } from './title-utils.mjs';
import { resolvePolicy } from './title-policy.mjs';
import { attentionReason } from './progress.mjs';

export async function planReconciliation({ since = Date.now() - 24 * 60 * 60 * 1000, limit = 80, auto = false, events } = {}) {
  const config = forAgent(loadConfig(), 'codex');
  const options = config.agents.codex;
  if (!config.enabled || !options.enabled || !options.statusPrefix || config.prefixStyle === 'off' ||
      config.protectionMode === 'manual' || (auto && !options.reconcile)) return [];

  const { sessions } = loadState();
  const stableBefore = Date.now() - 5000;
  const latest = new Map();
  for (const entry of events ?? listLifecycle({ since, limit, records: sessions })) {
    if (!entry.sessionId || !Number.isFinite(entry.at) || entry.at < since) continue;
    if ((latest.get(entry.sessionId)?.at ?? 0) <= entry.at) latest.set(entry.sessionId, entry);
  }
  const items = [];
  for (const entry of latest.values()) {
    const { sessionId, event, transcriptPath, rawTitle, at, turnId, assistantMessage, progress } = entry;
    const record = sessions[`codex:${sessionId}`];
    if (entry.offline || entry.internal || !record?.lastWrittenTitle || !record.lastWrittenCore || record.fullyLocked) continue;
    const sameTurn = turnId && turnId === record.turnId;
    if (!['start', 'stop', 'error'].includes(event)) continue;
    if (sameTurn && record.lastHookEvent === 'error' && event === 'stop') continue;
    const desktopStop = options.desktopSync ? confirmedDesktopStop(record, entry) : undefined;
    if (!desktopStop && rawTitle !== record.lastWrittenTitle && !(sameTurn && isRunningEcho(record, rawTitle, entry.titleSource))) continue;
    const lastChange = Math.max(record.lastHookAt || 0, record.manualAt || 0, record.lastReconciledAt || 0);
    const newTurn = turnId && !sameTurn && entry.startedAt > lastChange && entry.startedAt <= at;
    const waiting = event === 'start' && ['permission', 'waiting', 'review'].includes(progress?.waiting) && progress.waitingAt >= at;
    const answered = event === 'start' && sameTurn && !progress?.waiting && progress?.answeredAt >= at && record.status === 'waiting';
    const lifecycleAt = waiting ? progress.waitingAt : answered ? progress.answeredAt : at;
    if (!Number.isFinite(lifecycleAt) || lifecycleAt <= lastChange || lifecycleAt > Date.now()) continue;
    if (waiting && (at < (record.manualAt || 0) || (record.turnId && !sameTurn && !newTurn))) continue;
    if (auto && record.lastHookAt && lifecycleAt > stableBefore) continue;
    if (event === 'start' && record.lastHookAt && sameTurn && !waiting && !answered) continue;
    if (event !== 'start' && record.lastHookEvent === 'start' && record.turnId && turnId && !sameTurn && !newTurn) continue;
    if (record.statusDetail === 'permission' && (!turnId || !record.turnId || sameTurn) && !answered &&
        !(sameTurn && entry.progress && (event !== 'start' || waiting))) continue;
    if (event === 'stop' && !desktopStop && !assistantMessage?.trim()) continue;
    const protection = resolvePolicy(record, entry, config);
    if (protection.coreTitle !== record.lastWrittenCore) continue;
    const status = waiting ? 'waiting' : event === 'start' ? 'running' : desktopStop?.status ?? heuristicInferFinalState(assistantMessage, event);
    const detail = waiting ? progress.waiting : event === 'error' ? (entry.interrupted === false ? 'error' : 'interrupted')
      : desktopStop?.statusDetail ?? statusDetail(status, assistantMessage);
    const missedStart = event === 'start' && newTurn && record.turnId;
    if (auto && !missedStart && status === record.status && detail === (record.statusDetail || record.status)) continue;
    const newTitle = composeTitle(detail, record.lastWrittenCore, config, true, true);
    if (!newTitle || (!missedStart && newTitle === rawTitle && status === record.status && detail === (record.statusDetail || record.status))) continue;
    const reason = attentionReason(detail, assistantMessage);
    items.push({
      agent: 'codex', sessionId, transcriptPath, oldTitle: rawTitle, expectedTitle: rawTitle, newTitle,
      coreTitle: record.lastWrittenCore, status, statusDetail: detail, eventId: record.eventId ?? null,
      locked: protection.locked, styleOnly: true, source: 'reconcile', lifecycleAt, turnId, ok: true,
      ...(entry.nativeTitle ? { indexedAt: entry.indexedAt } : {}),
      ...(entry.desktopPreview ? { previewAt: entry.previewAt } : {}),
      ...(event === 'start' ? { activeTurn: true } : {}),
      ...(reason ? { attentionReason: reason } : {}),
    });
    if (limit > 0 && items.length >= limit) break;
  }
  return items;
}
