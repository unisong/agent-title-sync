import { forAgent, loadConfig, loadState } from './config.mjs';
import { listLifecycle } from './adapters/codex.mjs';
import { composeTitle, heuristicInferFinalState, resolveTitleProtection, statusDetail } from './title-utils.mjs';

export async function planReconciliation({ since = Date.now() - 24 * 60 * 60 * 1000, limit = 80, auto = false, events } = {}) {
  const config = forAgent(loadConfig(), 'codex');
  const options = config.agents.codex;
  if (!config.enabled || !options.enabled || !options.statusPrefix || config.prefixStyle === 'off' ||
      config.protectionMode === 'manual' || (auto && !options.reconcile)) return [];

  const { sessions } = loadState();
  const stableBefore = Date.now() - 5000;
  const latest = new Map();
  for (const entry of events ?? listLifecycle({ since, limit })) {
    if (!entry.sessionId || !Number.isFinite(entry.at) || entry.at < since) continue;
    if ((latest.get(entry.sessionId)?.at ?? 0) <= entry.at) latest.set(entry.sessionId, entry);
  }
  const items = [];
  for (const entry of latest.values()) {
    const { sessionId, event, transcriptPath, rawTitle, at, turnId, assistantMessage } = entry;
    const record = sessions[`codex:${sessionId}`];
    if (entry.offline || entry.internal || !record?.lastWrittenTitle || !record.lastWrittenCore || record.fullyLocked) continue;
    if (rawTitle !== record.lastWrittenTitle || at <= Math.max(record.lastHookAt || 0, record.manualAt || 0, record.lastReconciledAt || 0)) continue;
    if (auto && record.lastHookAt && at > stableBefore) continue;
    if (event === 'start' && record.lastHookAt && turnId && turnId === record.turnId) continue;
    if (record.statusDetail === 'permission' && (!turnId || !record.turnId || turnId === record.turnId)) continue;
    if (!['start', 'stop', 'error'].includes(event) || (event === 'stop' && !assistantMessage?.trim())) continue;
    const protection = resolveTitleProtection(record, entry);
    if (protection.coreTitle !== record.lastWrittenCore) continue;
    const status = event === 'start' ? 'running' : heuristicInferFinalState(assistantMessage, event);
    const detail = event === 'error' ? 'interrupted' : statusDetail(status, assistantMessage);
    if (auto && status === record.status && detail === (record.statusDetail || record.status)) continue;
    const newTitle = composeTitle(detail, record.lastWrittenCore, config, true, true);
    if (!newTitle || newTitle === rawTitle) continue;
    items.push({
      agent: 'codex', sessionId, transcriptPath, oldTitle: rawTitle, expectedTitle: rawTitle, newTitle,
      coreTitle: record.lastWrittenCore, status, statusDetail: detail, eventId: record.eventId ?? null,
      locked: protection.locked, styleOnly: true, source: 'reconcile', lifecycleAt: at, turnId, ok: true,
    });
    if (limit > 0 && items.length >= limit) break;
  }
  return items;
}
