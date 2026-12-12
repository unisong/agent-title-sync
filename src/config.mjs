import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(os.homedir(), '.agent-title-sync');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
export const STATE_PATH = path.join(DATA_DIR, 'state.json');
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

export const PREFIX_PRESETS = {
  emoji: {
    running: '⏳',
    waiting: '⏸️',
    done: '✅',
    error: '❌',
  },
  bracket: {
    running: '[进行中]',
    waiting: '[待确认]',
    done: '[已完成]',
    error: '[异常]',
  },
};

export function defaultConfig() {
  return {
    version: 1,
    enabled: true,
    prefixStyle: 'emoji',
    prefixes: { ...PREFIX_PRESETS.emoji },
    llm: {
      enabled: true,
      language: 'zh-CN',
      baseUrl: process.env.AGENT_TITLE_BASE_URL || process.env.OPENAI_BASE_URL || 'http://127.0.0.1:11434/v1',
      model: process.env.AGENT_TITLE_MODEL || 'qwen2.5:3b',
      apiKey: process.env.AGENT_TITLE_API_KEY || process.env.OPENAI_API_KEY || '',
      modelAliases: {},
      timeoutMs: 15000,
      maxTitleChars: 22,
      retitleOnTurns: [1, 3],
      customInstruction: '',
    },
    ui: {
      host: '127.0.0.1',
      port: 38425,
      idleShutdownMinutes: 45,
    },
    agents: {
      claude: { enabled: true, autoRename: true, statusPrefix: true },
      codex: { enabled: true, autoRename: true, statusPrefix: true, desktopSync: false },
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
    merged.llm.model = normalizeModelId(merged.llm.model, merged.llm.modelAliases);
    if (!SUPPORTED_LANGUAGES.includes(merged.llm.language)) {
      merged.llm.language = 'zh-CN';
    }
    if (merged.prefixStyle && PREFIX_PRESETS[merged.prefixStyle] && !raw.prefixes) {
      merged.prefixes = { ...PREFIX_PRESETS[merged.prefixStyle] };
    }
    return merged;
  } catch {
    return base;
  }
}

export function saveConfig(cfg) {
  ensureDataDirs();
  const base = defaultConfig();
  const merged = deepMerge(base, cfg);
  merged.llm.model = normalizeModelId(merged.llm.model, merged.llm.modelAliases);
  if (!SUPPORTED_LANGUAGES.includes(merged.llm.language)) {
    merged.llm.language = 'zh-CN';
  }
  if (merged.prefixStyle && PREFIX_PRESETS[merged.prefixStyle]) {
    merged.prefixes = {
      ...PREFIX_PRESETS[merged.prefixStyle],
      ...(cfg?.prefixes && cfg.prefixStyle === 'custom' ? cfg.prefixes : {}),
    };
  }
  atomicWriteJson(CONFIG_PATH, merged);
  return merged;
}

export function updateConfig(patch) {
  const current = loadConfig();
  const next = deepMerge(current, patch);
  if (patch?.prefixStyle && PREFIX_PRESETS[patch.prefixStyle] && !patch.prefixes) {
    next.prefixes = { ...PREFIX_PRESETS[patch.prefixStyle] };
  }
  if (patch?.llm?.model) {
    next.llm.model = normalizeModelId(patch.llm.model, next.llm.modelAliases);
  }
  return saveConfig(next);
}

export function loadState() {
  ensureDataDirs();
  if (!fs.existsSync(STATE_PATH)) {
    return { sessions: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.sessions !== 'object') {
      return { sessions: {} };
    }
    return parsed;
  } catch {
    return { sessions: {} };
  }
}

export function saveState(state) {
  ensureDataDirs();
  const entries = Object.entries(state.sessions || {});
  if (entries.length > 2000) {
    entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    state.sessions = Object.fromEntries(entries.slice(0, 1500));
  }
  atomicWriteJson(STATE_PATH, state);
}

export function sessionKey(agent, sessionId) {
  return `${agent}:${sessionId}`;
}

export function getSessionRecord(agent, sessionId) {
  const state = loadState();
  return state.sessions[sessionKey(agent, sessionId)] || null;
}

export function upsertSessionRecord(agent, sessionId, patch) {
  const state = loadState();
  const key = sessionKey(agent, sessionId);
  const prev = state.sessions[key] || {
    agent,
    sessionId,
    coreTitle: '',
    status: '',
    locked: false,
    turnCount: 0,
    llmTitledTurn: 0,
    createdAt: Date.now(),
  };
  const next = {
    ...prev,
    ...patch,
    agent,
    sessionId,
    updatedAt: Date.now(),
  };
  state.sessions[key] = next;
  saveState(state);
  return next;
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

export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    try { fs.unlinkSync(tmp); } catch {}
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
