import * as claude from './claude.mjs';
import * as codex from './codex.mjs';
import * as antigravity from './antigravity.mjs';
import * as opencode from './opencode.mjs';
import * as cursor from './cursor.mjs';
import * as gemini from './gemini.mjs';
import * as dsh from './dsh.mjs';
import * as workbuddy from './workbuddy.mjs';

export const ADAPTERS = {
  claude,
  codex,
  antigravity,
  opencode,
  cursor,
  gemini,
  dsh,
  workbuddy,
};

export function getAdapter(agent) {
  const key = String(agent || '').toLowerCase().trim();
  const adapter = ADAPTERS[key];
  if (!adapter) {
    throw new Error(`Unsupported agent: ${agent}. Supported: ${Object.keys(ADAPTERS).join(', ')}`);
  }
  return adapter;
}
