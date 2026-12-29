import { createHash } from 'node:crypto';
import { listTitleHistory } from './config.mjs';
import { isWrittenTitle, parseTitlePrefix, resolveTitleProtection } from './title-utils.mjs';
import { cleanAntigravityPrompt, initialTranscriptPrompt } from './adapters/antigravity.mjs';

export function promptHash(prompt) {
  return prompt ? createHash('sha256').update(prompt).digest('hex') : undefined;
}

export function looksLikeManualTitle(title) {
  return /^(?:(?:我|用户)?手动(?:设置|命名|改名)|自定义(?:名称|标题)|不要(?:改|覆盖)|保留(?:此|原)名|我的(?:名称|标题)|长期项目)/iu.test(
    cleanAntigravityPrompt(title),
  );
}

function initialAntigravityLock(record, live) {
  if (record.agent !== 'antigravity' || record.llmTitledTurn || record.titles || !record.lastHookAt ||
      live.offline || live.titleSource !== 'unknown' || live.rawTitle !== record.lastWrittenTitle ||
      !record.coreTitle || record.coreTitle !== record.lastWrittenCore || looksLikeManualTitle(record.coreTitle)) return false;
  if (record.deferredInput) {
    const { createdAt, observedAt, expected, core } = record.deferredInput;
    if (live.createdAt !== createdAt || record.coreTitle !== core) return false;
    const prompt = initialTranscriptPrompt(record.sessionId, createdAt, observedAt);
    return Boolean(prompt && (!expected || promptHash(prompt) === expected));
  }
  if (record.lockSource) return false;
  const age = record.createdAt - live.createdAt;
  if (!(age >= 0 && age <= 5000)) return false;
  const [initial, fallback, later] = listTitleHistory('antigravity', record.sessionId, { limit: 3, oldest: true });
  if (later || initial?.source !== 'unknown' || initial.locked || fallback?.source !== 'fallback' || !fallback.locked ||
      initial.coreTitle !== record.coreTitle || fallback.coreTitle !== record.coreTitle || initial.at !== fallback.at ||
      initial.at < record.createdAt || initial.at - live.createdAt > 5000) return false;
  return Boolean(initialTranscriptPrompt(record.sessionId, live.createdAt, initial.at));
}

export function hasManualLock(record) {
  return Boolean(record?.fullyLocked || (record?.locked && (record.lockSource === 'explicit' ||
    record.lockSource === 'manual' || (!record.lockSource && record.manualAt))));
}

export function hasGeneratedTitle(record) {
  return Boolean(record?.titles && record.llmTitledTurn);
}

export function canUpdateTitle(cfg, agent) {
  const options = cfg.agents[agent];
  return cfg.enabled && cfg.llm.enabled && options?.enabled && options.autoRename &&
    !['manual', 'status-only'].includes(cfg.protectionMode);
}

export function unchangedManagedTitle(record, title) {
  return title && record?.lastWrittenTitle === title && record.lastWrittenCore && record.coreTitle === record.lastWrittenCore &&
    !record.locked && !record.fullyLocked && !record.greeting && !record.unlockedCore && record.status !== 'running';
}

export function canRetitle(record, cfg, event) {
  if (record.locked || record.fullyLocked || record.greeting || cfg.protectionMode === 'status-only') return false;
  const turn = record.turnCount || 1;
  if (event === 'stop' && record.failedTitleTurn === turn && /HTTP (?:401|403)/.test(record.lastHookModelError)) return false;
  const missing = (record.lastHookModelError || record.pendingTitleRetry) && !hasGeneratedTitle(record);
  return record.nativeTitlePending || (record.llmTitledTurn !== turn &&
    (turn === 1 || record.desktopPreviewPending || record.unlockedCore !== undefined ||
      cfg.llm.retitleOnTurns?.includes(turn) || Boolean(missing)));
}

function lockSource(record, live) {
  if (hasManualLock(record)) return record.lockSource === 'manual' ? 'manual' : 'explicit';
  if (live.titleSource === 'manual') return 'manual';
  if (record?.lastWrittenTitle && live.rawTitle && !isWrittenTitle(record, live.rawTitle, live.titleSource)) return 'external';
  if (record?.locked && record.lockSource) return record.lockSource;
  if (record?.locked && record.lastWrittenCore && record.agent && record.sessionId) {
    const history = listTitleHistory(record.agent, record.sessionId, { limit: 2, variant: record.variant });
    if (history.some(entry => entry.source === 'external' &&
        parseTitlePrefix(entry.coreTitle).coreTitle === parseTitlePrefix(record.lastWrittenCore).coreTitle)) return 'external';
  }
  return 'unknown';
}

export function resolvePolicy(record, live, cfg, fresh = false) {
  if (cfg.agent === 'codex' && live.titleSource === 'manual' && !record?.manualAt &&
      record?.lastWrittenCore && record.lastWrittenTitle === live.rawTitle && !hasManualLock(record)) {
    return { locked: true, lockSource: 'manual', coreTitle: record.lastWrittenCore };
  }
  const verifiedDesktop = live.titleSource === 'automatic' && (live.desktopPreview || live.nativeTitle);
  if (record?.locked && !hasManualLock(record) && record.lockSource !== 'external' &&
      (verifiedDesktop || initialAntigravityLock(record, live))) {
    const decision = resolveTitleProtection({ ...record, locked: false }, live);
    if (!decision.locked) return { ...decision, recovered: true };
  }
  const unverifiedChange = cfg.protectionMode === 'strict' && !fresh && !verifiedDesktop && live.titleSource === 'automatic' &&
    live.rawTitle && record?.lastWrittenTitle && record.lastWrittenTitle !== live.rawTitle && record.unlockedCore !== live.rawTitle;
  const decision = resolveTitleProtection(record, unverifiedChange ? { ...live, titleSource: 'unknown' } : live, { fresh });
  if (decision.locked) decision.lockSource = lockSource(record, live);
  return decision;
}
