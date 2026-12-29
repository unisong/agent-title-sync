import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RUNTIME_DIR, atomicWriteJson, forAgent, loadConfig } from './config.mjs';
import { generatedDisplay } from './naming.mjs';
import { compatiblePreviewRule } from './llm.mjs';

const legacyFile = path.join(RUNTIME_DIR, 'title-previews.json');
const fields = ['agent', 'sessionId', 'variant', 'oldTitle', 'expectedTitle', 'eventId', 'indexedAt', 'previewAt', 'dshSeq', 'status', 'statusDetail', 'promptFallback',
  'titleRule', 'titleLimit', 'titleLanguage', 'titleStyle', 'titleSource', 'titles', 'coreTitle', 'newTitle', 'source', 'ok', 'skipped', 'error', 'lastError'];

export function previewKey(item) {
  return JSON.stringify([item.agent, item.sessionId, item.variant]);
}

export function savedCandidate(item) {
  const saved = Object.fromEntries(fields.filter(field => item[field] !== undefined).map(field => [field, item[field]]));
  return { ...saved, candidateId: randomUUID(), dryRun: true, ...(item.full ? { full: true } : { outdatedOnly: true }) };
}

export function writable(item) {
  return Boolean(item?.ok && !item.skipped && !item.pending && !item.stale && !item.applied && item.newTitle);
}

function readStore(file = legacyFile) {
  if (!fs.existsSync(file)) return { version: 1, items: [], history: [] };
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data?.version !== 1 || !Array.isArray(data.items) || !Array.isArray(data.history)) {
    throw new Error('无法识别本地标题预览，已保留原文件');
  }
  return data;
}

export function matchingPreviewCandidates() {
  let saved;
  return (row, cfg) => {
    if (!saved) {
      try { saved = new Map(readStore().items.map(item => [previewKey(item), item])); }
      catch { saved = new Map(); }
    }
    const latest = saved.get(previewKey({ ...row, sessionId: row.id }));
    const item = latest?.priorSuccess && compatiblePreviewRule(latest.priorSuccess, cfg) ? latest.priorSuccess : latest;
    if (writable(item) && item.oldTitle === row.title && item.eventId === row.eventId &&
        compatiblePreviewRule(item, cfg)) return item.titles;
  };
}

function reconcileCandidate(row, entry, config) {
  if (!entry) return { ...row, pending: true };
  if (entry.appliedEvent) {
    const adopted = row.eventId === entry.appliedEvent && row.oldTitle === entry.newTitle && row.titleRule === entry.titleRule;
    return { ...row, candidateId: entry.candidateId, pending: true, adopted };
  }
  const scoped = forAgent(config, row.agent);
  const { priorSuccess, ...latest } = entry;
  const saved = priorSuccess && compatiblePreviewRule(priorSuccess, scoped)
    ? { ...priorSuccess, candidateId: entry.candidateId } : latest;
  const same = row.oldTitle === saved.oldTitle && (!row.full || row.expectedTitle === saved.expectedTitle) &&
    row.eventId === saved.eventId && row.indexedAt === saved.indexedAt && row.previewAt === saved.previewAt && compatiblePreviewRule(saved, scoped);
  if (!same) {
    return { ...row, candidateId: saved.candidateId, newTitle: saved.newTitle, skipped: true, stale: true, error: '名称、状态或规则已变，需重新生成' };
  }
  const item = { ...saved, titleRule: row.titleRule, titleLimit: row.titleLimit, transcriptPath: row.transcriptPath, cwd: row.cwd };
  if (!writable(saved)) return item;
  const display = generatedDisplay(saved.titles, scoped, saved.agent, saved.statusDetail || saved.status, row.cwd);
  if (display.error) return { ...item, ok: false, error: display.error };
  return { ...item, ...display };
}

function queueKey(item) {
  return JSON.stringify([previewKey(item), item.oldTitle, item.expectedTitle, item.eventId, item.titleRule, item.candidateId]);
}

export function openTitlePreviews(full = false) {
  const file = full ? path.join(RUNTIME_DIR, 'full-title-previews.json') : legacyFile;
  const data = readStore(file);
  const queues = new Map(Object.entries(data.queues || {}).map(([agent, keys]) => [agent, new Set(keys)]));
  const current = new Map(data.items.map(item => [previewKey(item), item]));
  let dirty = false;
  function flush() {
    if (!dirty) return;
    const pending = Object.fromEntries([...queues].filter(([, keys]) => keys.size).map(([agent, keys]) => [agent, [...keys]]));
    atomicWriteJson(file, { version: 1, items: [...current.values()], history: data.history, queues: pending });
    dirty = false;
  }
  function view(rows, version = 'current') {
    const archive = data.history.find(entry => entry.id === version);
    if (version !== 'current' && !archive) throw new Error('找不到所选预览');
    const lookup = archive ? new Map(archive.items.map(item => [previewKey(item), item])) : current;
    const config = loadConfig();
    const items = rows.map(row => reconcileCandidate(row, lookup.get(previewKey(row)), config));
    return { items, version, history: data.history.map(({ id, label }) => ({ id, label })) };
  }
  function save(row, item) {
    const key = previewKey(row);
    const previous = current.get(key);
    if (item.skipped) return { ...item, candidateId: previous?.candidateId, titleRule: row.titleRule };
    const success = writable(previous) && !previous.appliedEvent ? previous : previous?.priorSuccess;
    let result = savedCandidate({ titleRule: row.titleRule, titleLimit: row.titleLimit, ...item, full });
    let retained;
    if (!item.ok && success && success.oldTitle === row.oldTitle && success.eventId === row.eventId) {
      const candidate = reconcileCandidate(row, success, loadConfig());
      if (candidate.stale) result.priorSuccess = success;
      else {
        result = { ...success, lastError: item.error || '重新生成失败' };
        retained = { ...candidate, lastError: result.lastError };
      }
    }
    current.set(key, result);
    dirty = true;
    const { priorSuccess, ...visible } = retained || result;
    return { ...visible, aliasOriginal: retained ? retained.aliasOriginal : item.aliasOriginal,
      transcriptPath: item.transcriptPath ?? row.transcriptPath, cwd: item.cwd ?? row.cwd };
  }
  function unchanged(items) {
    return items.every(item => current.get(previewKey(item))?.candidateId === item.candidateId);
  }
  function markApplied(item) {
    const entry = current.get(previewKey(item));
    if (!item.appliedEvent || !entry || entry.candidateId !== item.candidateId) return;
    current.set(previewKey(item), { ...entry, candidateId: randomUUID(), appliedEvent: item.appliedEvent });
    dirty = true;
  }
  function start(agent, rows) {
    queues.set(agent, new Set(rows.map(queueKey)));
    dirty = true;
    flush();
  }
  function finish(agent, row) {
    if (queues.get(agent)?.delete(queueKey(row))) dirty = true;
  }
  function queued(agent, row) {
    return queues.get(agent)?.has(queueKey(row)) ?? false;
  }
  return { view, save, flush, unchanged, start, finish, queued, markApplied };
}
