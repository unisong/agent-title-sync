import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { enrichEventLogs, enrichLegacyBatchLog } from '../src/log-enrichment.mjs';

const temporary = fs.realpathSync(os.tmpdir());
const backupsDir = fs.mkdtempSync(path.join(temporary, 'ats-logs-'));
const batchId = '5fb016e4-fe52-414c-a8a3-19daf9fd6928';
const snapshotTimestamp = Date.parse('2026-12-14T11:11:22.475Z');
const snapshotPath = path.join(backupsDir, `titles-snapshot-${snapshotTimestamp}-${batchId}.json`);
const event = {
  ts: '2026-12-14T11:11:24.693Z', agent: 'codex', event: 'backfill', action: 'batch',
  title: '写入 58/58 条，跳过 0 条', ok: true,
};
const snapshot = {
  batchId, createdAt: new Date(snapshotTimestamp).toISOString(), count: 58,
  items: Array.from({ length: 58 }, (_, index) => ({ agent: index < 18 ? 'codex' : 'antigravity' })),
};

test.after(() => {
  assert.equal(path.dirname(fs.realpathSync(backupsDir)), temporary);
  fs.rmSync(backupsDir, { recursive: true, force: true });
});

test('a uniquely matched complete legacy snapshot supplies the client breakdown without changing the log', () => {
  fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));
  const [result] = enrichEventLogs([event], backupsDir);
  assert.deepEqual(result.legacyBatch.clients, { codex: 18, antigravity: 40 });
  assert.equal(result.legacyBatch.batchId, batchId);
  assert.equal(result.displayTitle, `${event.title} · 分项 codex 18 条、antigravity 40 条`);
  assert.equal(result.agent, event.agent);
  assert.equal(result.title, event.title);
});

test('legacy reconcile batches use their matching snapshot for the client breakdown', () => {
  fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));
  const reconcileEvent = { ...event, event: 'reconcile' };
  const result = enrichLegacyBatchLog(reconcileEvent, backupsDir);
  assert.deepEqual(result.legacyBatch.clients, { codex: 18, antigravity: 40 });
  assert.equal(result.legacyBatch.batchId, batchId);
  assert.equal(result.event, 'reconcile');
});

test('ambiguous, incomplete, failed or mismatched snapshots keep legacy batches unclassified', () => {
  fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));
  const secondId = '6fb016e4-fe52-414c-a8a3-19daf9fd6928';
  fs.writeFileSync(path.join(backupsDir, `titles-snapshot-${snapshotTimestamp + 1000}-${secondId}.json`), JSON.stringify({
    ...snapshot, batchId: secondId, createdAt: new Date(snapshotTimestamp + 1000).toISOString(),
  }));
  const result = enrichLegacyBatchLog(event, backupsDir);
  assert.equal(result.displayAgent, 'codex（旧格式未分类）');
  assert.equal(result.displayTitle, undefined);
  assert.equal(result.legacyBatch, undefined);
  assert.equal(enrichLegacyBatchLog({ ...event, title: '写入 58/57 条，跳过 0 条' }, backupsDir).legacyBatch, undefined);
  assert.equal(enrichLegacyBatchLog({ ...event, batchId }, backupsDir).displayAgent, undefined);
  assert.equal(enrichLegacyBatchLog({ ...event, event: 'stop' }, backupsDir).displayAgent, undefined);
});

test('snapshot candidates must prove filename ID, timestamp, processed count and first client', () => {
  for (const name of fs.readdirSync(backupsDir)) fs.rmSync(path.join(backupsDir, name));
  fs.writeFileSync(snapshotPath, JSON.stringify({ ...snapshot, batchId: 'different' }));
  assert.equal(enrichLegacyBatchLog(event, backupsDir).legacyBatch, undefined);
  fs.writeFileSync(snapshotPath, JSON.stringify({ ...snapshot, items: snapshot.items.slice(1) }));
  assert.equal(enrichLegacyBatchLog(event, backupsDir).legacyBatch, undefined);
});
