import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const SHIM = path.join(os.homedir(), '.agent-title-sync', 'run.mjs');

function dispatchHook(eventName, payload) {
  if (!payload?.session_id || !fs.existsSync(SHIM)) return;
  try {
    const child = spawn(process.execPath, ['--no-warnings', SHIM, 'hook', 'opencode', eventName], {
      detached: true,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.stdin.end(JSON.stringify(payload));
    child.unref();
  } catch {
    // never disrupt OpenCode
  }
}

function resolveSessionId(event) {
  const props = event?.properties || event?.data || {};
  return (
    props.sessionID ||
    props.sessionId ||
    props.info?.sessionID ||
    props.info?.id ||
    props.part?.sessionID ||
    ''
  );
}

function handleEvent(event) {
  const type = String(event?.type || '');
  const sid = resolveSessionId(event);
  if (!sid) return;
  const props = event?.properties || event?.data || {};

  if (type === 'session.status') {
    const st = props.status?.type;
    if (st === 'busy' || st === 'retry') dispatchHook('start', { session_id: sid });
    else if (st === 'idle') dispatchHook('stop', { session_id: sid });
  } else if (type === 'session.execution.started') {
    dispatchHook('start', { session_id: sid });
  } else if (type === 'session.idle' || type === 'session.execution.succeeded') {
    dispatchHook('stop', { session_id: sid });
  } else if (type === 'session.error' || type === 'session.execution.failed' || type === 'session.execution.interrupted') {
    dispatchHook('error', { session_id: sid });
  } else if (type === 'permission.asked' || type === 'question.asked' || type === 'form.created') {
    dispatchHook('wait', { session_id: sid });
  }
}

export async function AgentTitleSyncOpenCodePlugin() {
  return {
    event: async ({ event }) => {
      try { handleEvent(event); } catch {}
    },
  };
}

async function setupOpenCode2(ctx) {
  const noop = async () => {};
  try {
    if (!ctx || typeof ctx.event?.subscribe !== 'function') return noop;
    const controller = new AbortController();
    const loop = (async () => {
      for await (const input of ctx.event.subscribe({ signal: controller.signal })) {
        if (controller.signal.aborted) break;
        handleEvent(input);
      }
    })().catch(() => {});
    return async () => {
      controller.abort();
      await loop;
    };
  } catch {
    return noop;
  }
}

export default {
  id: 'agent-title-sync',
  server: AgentTitleSyncOpenCodePlugin,
  setup: setupOpenCode2,
};
