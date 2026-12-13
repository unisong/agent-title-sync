import { createHash } from 'node:crypto';
import { KEYWORD_SEPARATOR_PATTERN } from './keyword-separators.mjs';

const sources = new Set(['manual', 'model', 'fallback', 'restore', 'rollback', 'restyle', 'duplicate', 'status', 'lock',
  'automatic', 'external', 'unknown', 'tool']);
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });
const actionStart = /^(?:修复|排查|分析|开发|新增|完成|添加|移除|删除|实现|优化|改进|重构|部署|配置|更新|升级|整理|编写|设计|检查|验证|测试|解决|调整|导出|生成|构建|(?:add|fix|debug|deploy|implement|improve|refactor|remove|resolve|set up|test|update|write)\b)/iu;

export function initializeTitleHistory(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS title_history (
    id INTEGER PRIMARY KEY, session_key TEXT NOT NULL, variant TEXT NOT NULL,
    coreTitle TEXT NOT NULL, source TEXT NOT NULL, locked INTEGER NOT NULL, fullyLocked INTEGER NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS history_session ON title_history(session_key, variant, id);
  CREATE TABLE IF NOT EXISTS preference_samples (
    session_hash TEXT PRIMARY KEY, shorter INTEGER NOT NULL, longer INTEGER NOT NULL,
    keyword INTEGER NOT NULL, action INTEGER NOT NULL, question INTEGER NOT NULL
  )`);
}

export function readTitleHistory(db, key, { id, variant = '', beforeId = Number.MAX_SAFE_INTEGER, limit = 50, oldest = false }) {
  variant ??= '';
  if (typeof variant !== 'string' || !Number.isSafeInteger(beforeId) || !Number.isSafeInteger(limit) || limit < 1) return [];
  return db.prepare(`SELECT id, coreTitle, source, locked, fullyLocked, at FROM title_history
    WHERE session_key = ? AND variant = ? AND id ${id ? '=' : '<'} ? ORDER BY id ${oldest ? 'ASC' : 'DESC'} LIMIT ?`)
    .all(key, variant, id ?? beforeId, Math.min(limit, 200))
    .map(row => ({ ...row, locked: Boolean(row.locked), fullyLocked: Boolean(row.fullyLocked) }));
}

export function recordTitleChange(db, key, previous, next, history) {
  const { source, beforeSource = 'unknown', learn, beforePrompt, afterPrompt, promptCore } = history;
  const variant = history.variant ?? '';
  const [last] = readTitleHistory(db, key, { variant, limit: 1 });
  const previousTitle = variant === (previous.variant ?? '') && !previous.promptFallback && !beforePrompt
    ? previous.lastWrittenCore : undefined;
  const before = beforePrompt ? '' : history.beforeCore ?? previousTitle;
  const after = afterPrompt || next.promptFallback || (beforePrompt && next.coreTitle?.trim() === promptCore?.trim())
    ? '' : next.coreTitle;
  function append(coreTitle, origin, record, at) {
    if (typeof coreTitle !== 'string' || !coreTitle.trim()) return;
    db.prepare(`INSERT INTO title_history (session_key, variant, coreTitle, source, locked, fullyLocked, at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(key, variant, coreTitle, sources.has(origin) ? origin : 'unknown', Number(!!record.locked), Number(!!record.fullyLocked), at);
  }
  if (!last && previousTitle && previousTitle !== before) {
    append(previousTitle, 'tool', previous, previous.lastWriteAt || previous.updatedAt || next.updatedAt);
  }
  if (before && before !== last?.coreTitle) {
    const firstWrite = !last && previousTitle === before && Number.isFinite(previous.lastWriteAt);
    append(before, beforeSource, previous, firstWrite ? previous.lastWriteAt : next.updatedAt);
  }
  const baseline = before && before !== last?.coreTitle ? previous : last;
  if (after !== (before || last?.coreTitle) || Boolean(baseline?.locked) !== Boolean(next.locked) ||
      Boolean(baseline?.fullyLocked) !== Boolean(next.fullyLocked)) {
    append(after, source, next, next.updatedAt);
  }
  if (learn === true && source === 'manual' && before?.trim() && after?.trim() && before !== after) {
    const hash = createHash('sha256').update(JSON.stringify([key, variant])).digest('hex');
    const delta = Array.from(graphemes.segment(after)).length - Array.from(graphemes.segment(before)).length;
    db.prepare('INSERT OR REPLACE INTO preference_samples VALUES (?, ?, ?, ?, ?, ?)')
      .run(hash, Number(delta <= -3), Number(delta >= 3), Number(KEYWORD_SEPARATOR_PATTERN.test(after)), Number(actionStart.test(after)), Number(/[?？]$/u.test(after)));
  }
}

export function readPreferenceStats(db) {
  return { ...db.prepare(`SELECT COUNT(*) AS samples, TOTAL(shorter) AS shorter, TOTAL(longer) AS longer,
    TOTAL(keyword) AS keyword, TOTAL(action) AS action, TOTAL(question) AS question FROM preference_samples`).get() };
}
