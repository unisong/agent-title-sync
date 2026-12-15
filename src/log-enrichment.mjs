import fs from 'node:fs';
import path from 'node:path';

const SNAPSHOT_NAME = /^titles-snapshot-(\d+)-([a-f0-9-]+)\.json$/u;
const MAX_SNAPSHOTS = 40;
const MATCH_WINDOW_MS = 2 * 60 * 1000;

function candidates(backupsDir, eventTime) {
  let names;
  try { names = fs.readdirSync(backupsDir); } catch { return []; }
  return names.map(name => {
    const match = name.match(SNAPSHOT_NAME);
    return match ? { name, timestamp: Number(match[1]), id: match[2] } : null;
  }).filter(item => item && eventTime >= item.timestamp && eventTime - item.timestamp <= MATCH_WINDOW_MS)
    .sort((a, b) => b.timestamp - a.timestamp);
}

function readSnapshot(backupsDir, candidate) {
  try {
    const filePath = path.join(backupsDir, candidate.name);
    const fileInfo = fs.lstatSync(filePath);
    if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) return null;
    const snapshot = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const createdAt = Date.parse(snapshot.createdAt);
    if (snapshot.batchId !== candidate.id || !Number.isInteger(snapshot.count) || !Array.isArray(snapshot.items) ||
        snapshot.count !== snapshot.items.length || createdAt !== candidate.timestamp) return null;
    return snapshot;
  } catch { return null; }
}

export function enrichLegacyBatchLog(entry, backupsDir) {
  const base = { ...entry };
  if (entry?.batchId || !['backfill', 'reconcile'].includes(entry?.event) || entry?.action !== 'batch') return base;
  base.displayAgent = `${entry.agent || '-'}（旧格式未分类）`;
  const match = String(entry.title || '').match(/^写入\s+(\d+)\/(\d+)\s+条，跳过\s+(\d+)\s+条$/u);
  if (entry.ok === false || !match || Number(match[1]) !== Number(match[2]) || Number(match[3]) !== 0) return base;
  const eventTime = Date.parse(entry.ts);
  if (!Number.isFinite(eventTime)) return base;
  const snapshotFiles = candidates(backupsDir, eventTime);
  if (snapshotFiles.length > MAX_SNAPSHOTS) return base;
  const matches = snapshotFiles.map(candidate => ({ candidate, snapshot: readSnapshot(backupsDir, candidate) }))
    .filter(({ snapshot }) => snapshot && snapshot.count === Number(match[2]) && snapshot.items[0]?.agent === entry.agent &&
      snapshot.items.every(item => typeof item?.agent === 'string' && item.agent && item.ok !== false && !item.skipped));
  if (matches.length !== 1) return base;
  const [{ snapshot }] = matches;
  const grouped = Object.groupBy(snapshot.items, item => item.agent);
  base.displayAgent = `${entry.agent || '-'}（旧格式，已核对快照）`;
  base.displayTitle = `${entry.title} · 分项 ` + Object.entries(grouped).map(([agent, items]) => `${agent} ${items.length} 条`).join('、');
  base.legacyBatch = { batchId: snapshot.batchId, snapshotCreatedAt: snapshot.createdAt,
    clients: Object.fromEntries(Object.entries(grouped).map(([agent, items]) => [agent, items.length])) };
  return base;
}

export function enrichEventLogs(logs, backupsDir) {
  return logs.map(entry => enrichLegacyBatchLog(entry, backupsDir));
}
