import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { initializeTitleHistory, recordTitleChange, readTitleHistory, readPreferenceStats } from './title-history.mjs';
import { DEFAULT_KEYWORD_SEPARATOR, KEYWORD_SEPARATORS, KEYWORD_SEPARATOR_PATTERN, resolveKeywordSeparator } from './keyword-separators.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(os.homedir(), '.agent-title-sync');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
export const STATE_PATH = path.join(DATA_DIR, 'state.json');
export const STATE_DB_PATH = path.join(DATA_DIR, 'state.sqlite');
export const EVENTS_LOG_PATH = path.join(DATA_DIR, 'events.jsonl');
export const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
export const RUNTIME_DIR = path.join(DATA_DIR, 'runtime');
export const AGY_ENDPOINT_PATH = path.join(RUNTIME_DIR, 'antigravity-endpoint.json');
export const UI_INFO_PATH = path.join(RUNTIME_DIR, 'ui-server.json');

export const SUPPORTED_AGENTS = [
  'claude',
  'codex',
  'antigravity',
  'opencode',
  'cursor',
  'gemini',
  'dsh',
  'workbuddy',
];

export const AGENT_LABELS = {
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  gemini: 'Gemini CLI',
  dsh: 'DeepSeek Harness',
  workbuddy: 'WorkBuddy / CodeBuddy',
};

export const SUPPORTED_LANGUAGES = ['zh-CN', 'ja', 'ko', 'en'];
export const DEFAULT_TITLE_CHARS = 60;
export const MIN_TITLE_CHARS = 8;
export const MAX_TITLE_CHARS = 80;
export const DSH_TITLE_BYTES = 80;
export const LEGACY_TITLE_DEFAULTS = [22, 28];
export { KEYWORD_SEPARATORS };

export const PREFIX_PRESETS = {
  emoji: {
    running: '⏳',
    waiting: '⏸️',
    done: '✅',
    error: '❌',
    permission: '🔐', review: '📋', interrupted: '⏹️', unknown: '⚪',
  },
  bracket: {
    running: '[进行中]',
    waiting: '[待确认]',
    done: '[已完成]',
    error: '[异常]',
    permission: '[待授权]', review: '[待验收]', interrupted: '[中断]', unknown: '[未知]',
  },
  plain: { running: '◐', waiting: '?', done: '✓', error: '×', permission: '!', review: '◇', interrupted: '■', unknown: '·' },
  focus: { running: '⏳', waiting: '⏸️', done: '', error: '❌', permission: '🔐', review: '📋', interrupted: '', unknown: '' },
  off: { running: '', waiting: '', done: '', error: '', permission: '', review: '', interrupted: '', unknown: '' },
};

export const STYLE_OPTIONS = {
  progressMode: ['basic', 'stage', 'detailed'],
  titleLength: ['short', 'standard', 'detailed'],
  titleStyle: ['topic', 'action', 'question', 'result', 'natural', 'keywords', 'project'],
  keywordSeparator: KEYWORD_SEPARATORS,
  prefixStyle: [...Object.keys(PREFIX_PRESETS), 'custom'],
  prefixPosition: ['prefix', 'suffix'],
  protectionMode: ['strict', 'smart', 'status-only', 'manual'],
};

export const PROVIDER_PRESETS = Object.freeze({
  nebius: Object.freeze({
    id: 'nebius',
    label: 'Nebius Token Factory',
    baseUrl: 'https://api.tokenfactory.nebius.com/v1',
    model: 'meta-llama/Meta-Llama-3.3-70B-Instruct',
    envKey: 'NEBIUS_API_KEY',
  }),
  ollama: Object.freeze({
    id: 'ollama',
    label: 'Ollama (Local)',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:3b',
    envKey: '',
  }),
  deepseek: Object.freeze({
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    envKey: 'DEEPSEEK_API_KEY',
  }),
  openrouter: Object.freeze({
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'qwen/qwen-2.5-72b-instruct',
    envKey: 'OPENROUTER_API_KEY',
  }),
});

export function resolveProviderPreset(name) {
  const key = String(name || '').trim().toLowerCase();
  if (!Object.hasOwn(PROVIDER_PRESETS, key)) {
    throw new Error(`无效的接口预设 "${name}"，可选: ${Object.keys(PROVIDER_PRESETS).join(', ')}`);
  }
  return PROVIDER_PRESETS[key];
}

export function forAgent(config, agent) {
  const options = config.agents?.[agent] || {};
  const merged = { ...config, agent };
  for (const field of Object.keys(STYLE_OPTIONS)) merged[field] = options[field] ?? config[field];
  const preset = PREFIX_PRESETS[merged.prefixStyle];
  merged.prefixes = merged.prefixStyle === 'custom'
    ? { ...PREFIX_PRESETS.emoji, ...config.prefixes, ...(options.prefixStyle === 'custom' ? options.prefixes : {}) }
    : { ...preset };
  return merged;
}

export function publicConfig(config) {
  const { apiKey, ...llm } = config.llm;
  return { ...config, llm };
}

export function defaultConfig() {
  return {
    version: 2,
    enabled: true,
    progressMode: 'basic',
    stallMinutes: 30,
    projectAliases: [],
    learnPreferences: false,
    titleLength: 'standard',
    titleStyle: 'topic',
    keywordSeparator: DEFAULT_KEYWORD_SEPARATOR,
    protectionMode: 'strict',
    prefixPosition: 'prefix',
    prefixStyle: 'emoji',
    prefixes: { ...PREFIX_PRESETS.emoji },
    llm: {
      enabled: true,
      language: 'zh-CN',
      baseUrl: process.env.AGENT_TITLE_BASE_URL || process.env.OPENAI_BASE_URL || 'http://127.0.0.1:11434/v1',
      model: process.env.AGENT_TITLE_MODEL || 'qwen2.5:3b',
      fallbackModel: '',
      apiKey: process.env.AGENT_TITLE_API_KEY || process.env.OPENAI_API_KEY || '',
      modelAliases: {},
      timeoutMs: 15000,
      maxTitleChars: DEFAULT_TITLE_CHARS,
      retitleOnTurns: [1, 3],
      customInstruction: '',
    },
    ui: {
      host: '127.0.0.1',
      port: 38425,
      idleShutdownMinutes: 45,
      autoCheckUpdates: false,
    },
    agents: {
      claude: { enabled: true, autoRename: true, statusPrefix: true },
      codex: { enabled: true, autoRename: true, statusPrefix: true, desktopSync: false, reconcile: true },
      antigravity: { enabled: true, autoRename: true, statusPrefix: true },
      opencode: { enabled: true, autoRename: true, statusPrefix: true },
      cursor: { enabled: true, autoRename: true, statusPrefix: true },
      gemini: { enabled: true, autoRename: true, statusPrefix: true },
      dsh: { enabled: true, autoRename: true, statusPrefix: true },
      workbuddy: { enabled: true, autoRename: true, statusPrefix: true, includeWorkbuddyAi: true },
    },
  };
}

export function ensureDataDirs() {
  for (const dir of [DATA_DIR, BACKUPS_DIR, RUNTIME_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function normalizeModelId(model, aliases = null) {
  const trimmed = String(model || '').trim();
  if (!trimmed) return process.env.AGENT_TITLE_MODEL || 'qwen2.5:3b';
  if (aliases && typeof aliases === 'object') {
    const key = trimmed.toLowerCase();
    for (const [alias, target] of Object.entries(aliases)) {
      if (alias.toLowerCase() === key && typeof target === 'string' && target.trim()) {
        return target.trim();
      }
    }
  }
  return trimmed;
}

export function fallbackModelId(llm) {
  if (typeof llm?.fallbackModel !== 'string' || !llm.fallbackModel.trim()) return '';
  const fallback = normalizeModelId(llm.fallbackModel, llm.modelAliases);
  const primary = normalizeModelId(llm.model, llm.modelAliases);
  return fallback.toLowerCase() === primary.toLowerCase() ? '' : fallback;
}

export function projectKey(value) {
  if (typeof value !== 'string' || /[\p{Cc}\u2028\u2029]/u.test(value)) return '';
  const project = value.trim().replaceAll('\\', '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\/(?=[a-z]:\/)/i, '');
  if (!project || project === '.' || project === '..') return '';
  if (/^[a-z]:\//i.test(project) || /^\/\/[^/]+\/[^/]+/.test(project)) {
    const normalized = path.win32.normalize(project).replaceAll('\\', '/').toLowerCase();
    return /^[a-z]:\/$/.test(normalized) ? normalized : normalized.replace(/\/$/, '');
  }
  if (value.trim().startsWith('/') && !project.startsWith('//')) return path.posix.normalize(project).replace(/\/$/, '') || '/';
  return /[/:]/.test(project) ? '' : project.toLowerCase();
}

export function validateProjectAliases(entries) {
  if (!Array.isArray(entries) || entries.length > 100) throw new Error('项目简称应为列表，最多 100 条');
  const seen = new Set();
  return entries.map((entry, index) => {
    const key = projectKey(entry?.project);
    if (!key || Array.from(entry.project.trim()).length > 512) {
      throw new Error(`第 ${index + 1} 条请填写项目名或绝对目录，最多 512 字`);
    }
    if (seen.has(key)) throw new Error(`第 ${index + 1} 条项目名或目录重复`);
    seen.add(key);
    if (typeof entry.alias !== 'string' || !entry.alias.trim() || Array.from(entry.alias.trim()).length > 32 ||
        /[\p{Cc}\u2028\u2029/\\]/u.test(entry.alias) || KEYWORD_SEPARATOR_PATTERN.test(entry.alias)) {
      throw new Error(`第 ${index + 1} 条简称限 1–32 字，不能包含换行、斜杠、反斜杠或标题分隔符`);
    }
    return { project: entry.project.trim(), alias: entry.alias.trim() };
  });
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function loadConfig() {
  ensureDataDirs();
  const base = defaultConfig();
  if (!fs.existsSync(CONFIG_PATH)) {
    saveConfig(base);
    return base;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const merged = deepMerge(base, raw);
    const idleShutdownMinutes = merged.ui?.idleShutdownMinutes;
    merged.ui.idleShutdownMinutes = Number.isInteger(idleShutdownMinutes) &&
      (idleShutdownMinutes === 0 || (idleShutdownMinutes >= 5 && idleShutdownMinutes <= 1440))
      ? idleShutdownMinutes : base.ui.idleShutdownMinutes;
    merged.ui.autoCheckUpdates = merged.ui.autoCheckUpdates === true;
    merged.learnPreferences = merged.learnPreferences === true;
    merged.keywordSeparator = resolveKeywordSeparator(merged.keywordSeparator);
    for (const options of Object.values(merged.agents || {})) {
      if (options?.keywordSeparator == null) continue;
      if (options.keywordSeparator === '▸') options.keywordSeparator = '›';
      else if (!KEYWORD_SEPARATORS.includes(options.keywordSeparator)) delete options.keywordSeparator;
    }
    try { merged.projectAliases = validateProjectAliases(merged.projectAliases); } catch { merged.projectAliases = []; }
    const limit = Number(merged.llm.maxTitleChars);
    const legacyDefault = (raw.version ?? 1) < 2 && LEGACY_TITLE_DEFAULTS.includes(limit);
    merged.llm.maxTitleChars = legacyDefault || !Number.isInteger(limit) || limit < MIN_TITLE_CHARS || limit > MAX_TITLE_CHARS
      ? DEFAULT_TITLE_CHARS : limit;
    merged.version = base.version;
    merged.llm.model = normalizeModelId(merged.llm.model, merged.llm.modelAliases);
    merged.llm.fallbackModel = fallbackModelId(merged.llm);
    if (!SUPPORTED_LANGUAGES.includes(merged.llm.language)) {
      merged.llm.language = 'zh-CN';
    }
    if (PREFIX_PRESETS[merged.prefixStyle]) merged.prefixes = { ...PREFIX_PRESETS[merged.prefixStyle] };
    return merged;
  } catch {
    return base;
  }
}

export function saveConfig(cfg) {
  ensureDataDirs();
  const base = defaultConfig();
  const merged = deepMerge(base, cfg);
  merged.version = base.version;
  if (typeof merged.learnPreferences !== 'boolean') throw new Error('命名偏好学习开关须为布尔值');
  if (typeof merged.ui?.autoCheckUpdates !== 'boolean') throw new Error('每日检查更新开关须为布尔值');
  merged.projectAliases = validateProjectAliases(merged.projectAliases);
  if (!Number.isInteger(merged.stallMinutes) || (merged.stallMinutes !== 0 && (merged.stallMinutes < 5 || merged.stallMinutes > 1440))) {
    throw new Error('疑似停滞时间须为 5–1440 之间的整数，设为 0 可关闭');
  }
  const idleShutdownMinutes = merged.ui?.idleShutdownMinutes;
  if (!Number.isInteger(idleShutdownMinutes) || (idleShutdownMinutes !== 0 && (idleShutdownMinutes < 5 || idleShutdownMinutes > 1440))) {
    throw new Error('管理台空闲退出时间须为 5–1440 之间的整数，设为 0 可始终运行');
  }
  const limit = merged.llm.maxTitleChars;
  if (!Number.isInteger(limit) || limit < MIN_TITLE_CHARS || limit > MAX_TITLE_CHARS) {
    throw new Error(`标题总字数上限须为 ${MIN_TITLE_CHARS}–${MAX_TITLE_CHARS} 之间的整数`);
  }
  merged.llm.model = normalizeModelId(merged.llm.model, merged.llm.modelAliases);
  if (typeof merged.llm.fallbackModel !== 'string') throw new Error('备选模型 ID 须为字符串');
  const fallback = fallbackModelId(merged.llm);
  if (merged.llm.fallbackModel.trim() && !fallback) throw new Error('备选模型须与主模型不同');
  merged.llm.fallbackModel = fallback;
  if (!SUPPORTED_LANGUAGES.includes(merged.llm.language)) {
    merged.llm.language = 'zh-CN';
  }
  for (const options of [merged, ...Object.values(merged.agents)]) {
    for (const [field, values] of Object.entries(STYLE_OPTIONS)) {
      if (options !== merged && options[field] == null) continue;
      if (!values.includes(options[field])) throw new Error(`无效的 ${field}`);
    }
    for (const [key, value] of Object.entries(options.prefixes || {})) {
      if (!Object.hasOwn(PREFIX_PRESETS.emoji, key) || typeof value !== 'string' || /[\r\n\t]/.test(value) || Array.from(value).length > 24) {
        throw new Error(`无效的状态标记 ${key}`);
      }
    }
  }
  if (PREFIX_PRESETS[merged.prefixStyle]) merged.prefixes = { ...PREFIX_PRESETS[merged.prefixStyle] };
  atomicWriteJson(CONFIG_PATH, merged);
  return merged;
}

export function updateConfig(patch) {
  const current = loadConfig();
  const next = deepMerge(current, patch);
  if (next.llm.baseUrl !== current.llm.baseUrl && patch?.llm?.fallbackModel === undefined) next.llm.fallbackModel = '';
  if (patch?.prefixStyle && PREFIX_PRESETS[patch.prefixStyle] && !patch.prefixes) {
    next.prefixes = { ...PREFIX_PRESETS[patch.prefixStyle] };
  }
  if (patch?.llm?.model) {
    next.llm.model = normalizeModelId(patch.llm.model, next.llm.modelAliases);
  }
  return saveConfig(next);
}

function withState(operation, write = false) {
  ensureDataDirs();
  const db = new DatabaseSync(STATE_DB_PATH);
  try {
    db.exec(write ? 'PRAGMA busy_timeout = 6000' : 'PRAGMA busy_timeout = 3500');
    const schemaVersion = db.prepare('PRAGMA user_version');
    let version = write ? null : schemaVersion.get().user_version;
    const transaction = write || version < 2;
    if (transaction) {
      db.exec('BEGIN IMMEDIATE');
      version = schemaVersion.get().user_version;
    }
    if (version === 0) {
      db.exec('CREATE TABLE IF NOT EXISTS sessions (key TEXT PRIMARY KEY, record TEXT NOT NULL)');
      if (fs.existsSync(STATE_PATH)) {
        const legacy = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
        if (!legacy?.sessions || typeof legacy.sessions !== 'object' || Array.isArray(legacy.sessions)) throw new Error('旧版状态文件格式错误，已保留原文件');
        const insert = db.prepare('INSERT OR IGNORE INTO sessions VALUES (?, ?)');
        for (const [key, record] of Object.entries(legacy.sessions)) insert.run(key, JSON.stringify(record));
      }
    }
    if (version < 2) {
      initializeTitleHistory(db);
      db.exec('PRAGMA user_version = 2');
    }
    const result = operation(db);
    if (transaction) db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

export function loadState() {
  return withState(db => ({ sessions: Object.fromEntries(db.prepare('SELECT key, record FROM sessions').all()
    .map(row => [row.key, JSON.parse(row.record)])) }));
}

export function saveState(state) {
  return withState(db => {
    const insert = db.prepare('INSERT OR REPLACE INTO sessions VALUES (?, ?)');
    for (const [key, record] of Object.entries(state.sessions || {})) insert.run(key, JSON.stringify(record));
  }, true);
}

export function sessionKey(agent, sessionId) {
  return `${agent}:${sessionId}`;
}

export function getSessionRecord(agent, sessionId) {
  return withState(db => JSON.parse(db.prepare('SELECT record FROM sessions WHERE key = ?').get(sessionKey(agent, sessionId))?.record ?? 'null'));
}

export function upsertSessionRecord(agent, sessionId, patch, expectedEventId, { replace = false, history, guard } = {}) {
  return withState(db => {
    const key = sessionKey(agent, sessionId);
    const record = db.prepare('SELECT record FROM sessions WHERE key = ?').get(key);
    const previous = record ? JSON.parse(record.record) : {
      coreTitle: '', status: '', locked: false, turnCount: 0, llmTitledTurn: 0, createdAt: Date.now(),
    };
    if (expectedEventId !== undefined && (previous.eventId ?? null) !== expectedEventId) return null;
    if (guard && !guard(previous)) return null;
    const next = { ...(replace ? {} : previous), ...patch, agent, sessionId, updatedAt: Date.now() };
    db.prepare('INSERT OR REPLACE INTO sessions VALUES (?, ?)').run(key, JSON.stringify(next));
    if (history) recordTitleChange(db, key, previous, next, history);
    return next;
  }, true);
}

export function listTitleHistory(agent, sessionId, { limit = 50, beforeId, variant, oldest } = {}) {
  return withState(db => readTitleHistory(db, sessionKey(agent, sessionId), { limit, beforeId, variant, oldest }));
}

export function getTitleHistoryEntry(agent, sessionId, id, { variant } = {}) {
  if (!Number.isSafeInteger(id) || id < 1) return null;
  return withState(db => readTitleHistory(db, sessionKey(agent, sessionId), { id, variant })[0] ?? null);
}

export function getPreferenceStats() {
  return withState(readPreferenceStats);
}

export function clearPreferenceStats(value) {
  if (value === undefined) return withState(db => db.prepare('DELETE FROM preference_samples').run().changes, true);
  const fields = { short: 'shorter', detailed: 'longer', keywords: 'keyword', action: 'action', question: 'question' };
  if (typeof value !== 'string' || !Object.hasOwn(fields, value)) throw new Error('无效的偏好类型');
  const field = fields[value];
  return withState(db => db.prepare(`UPDATE preference_samples SET ${field} = 0 WHERE ${field} = 1`).run().changes, true);
}

export function claimReconciliation(now, interval) {
  return withState(db => {
    db.exec('CREATE TABLE IF NOT EXISTS checkpoints (name TEXT PRIMARY KEY, started_at INTEGER NOT NULL)');
    const result = db.prepare(`INSERT INTO checkpoints VALUES ('codex', ?)
      ON CONFLICT(name) DO UPDATE SET started_at = excluded.started_at
      WHERE started_at <= ? OR started_at > excluded.started_at`).run(now, now - interval);
    return result.changes > 0;
  }, true);
}

export function appendEventLog(entry) {
  try {
    ensureDataDirs();
    const record = {
      ts: new Date().toISOString(),
      ...entry,
    };
    fs.appendFileSync(EVENTS_LOG_PATH, JSON.stringify(record) + '\n', 'utf8');
    const st = fs.statSync(EVENTS_LOG_PATH);
    if (st.size > 1024 * 1024) {
      const lines = fs.readFileSync(EVENTS_LOG_PATH, 'utf8').split('\n').filter(Boolean);
      fs.writeFileSync(EVENTS_LOG_PATH, lines.slice(-500).join('\n') + '\n', 'utf8');
    }
  } catch {
    // non-fatal
  }
}

export function readEventLogs(limit = 50) {
  if (!fs.existsSync(EVENTS_LOG_PATH)) return [];
  try {
    const lines = fs.readFileSync(EVENTS_LOG_PATH, 'utf8').split('\n').filter(Boolean);
    return lines
      .slice(-Math.max(1, Math.min(500, limit)))
      .reverse()
      .map((line) => {
        try { return JSON.parse(line); } catch { return { raw: line }; }
      });
  } catch {
    return [];
  }
}

export function atomicWriteJson(filePath, data, { expectedContent } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    if (expectedContent !== undefined && fs.readFileSync(filePath, 'utf8') !== expectedContent) return false;
    try {
      fs.renameSync(tmp, filePath);
      renamed = true;
    } catch (error) {
      if (expectedContent !== undefined) throw error;
      fs.copyFileSync(tmp, filePath);
    }
    return true;
  } finally {
    if (!renamed) {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
}

export function backupFileOnce(filePath, tag) {
  if (!fs.existsSync(filePath)) return null;
  ensureDataDirs();
  const safeTag = tag.replace(/[^a-zA-Z0-9._-]/g, '_');
  const dest = path.join(BACKUPS_DIR, `${safeTag}.orig.bak`);
  if (!fs.existsSync(dest)) {
    fs.copyFileSync(filePath, dest);
  }
  return dest;
}

export function saveAgyEndpoint(address, csrfToken) {
  if (!address || !csrfToken) return;
  ensureDataDirs();
  atomicWriteJson(AGY_ENDPOINT_PATH, {
    address,
    csrfToken,
    updatedAt: new Date().toISOString(),
  });
}

export function loadAgyEndpoint() {
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    const ep = {
      address: process.env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN,
      source: 'env',
    };
    saveAgyEndpoint(ep.address, ep.csrfToken);
    return ep;
  }
  if (!fs.existsSync(AGY_ENDPOINT_PATH)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(AGY_ENDPOINT_PATH, 'utf8'));
    if (d?.address && d?.csrfToken) return { ...d, source: 'cache' };
  } catch {}
  return null;
}
