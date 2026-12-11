import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DATA_DIR,
  BACKUPS_DIR,
  RUNTIME_DIR,
  PROJECT_ROOT,
  SUPPORTED_AGENTS,
  AGENT_LABELS,
  loadConfig,
  loadState,
  getSessionRecord,
  upsertSessionRecord,
  appendEventLog,
  saveAgyEndpoint,
  atomicWriteJson,
} from './config.mjs';
import {
  parseTitlePrefix,
  composeTitle,
  sanitizeCoreTitle,
  needsChineseRetitle,
  extractFallbackCoreTitle,
  heuristicInferFinalState,
} from './title-utils.mjs';
import { summarizeTitleAndState } from './llm.mjs';
import { getAdapter } from './adapters/index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const RUNNER_SHIM_PATH = path.join(DATA_DIR, 'run.mjs');

export function ensureRunnerShim() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const targetUrl = new URL('./cli.mjs', import.meta.url).href;
  const content = `import ${JSON.stringify(targetUrl)};\n`;
  if (!fs.existsSync(RUNNER_SHIM_PATH) || fs.readFileSync(RUNNER_SHIM_PATH, 'utf8') !== content) {
    fs.writeFileSync(RUNNER_SHIM_PATH, content, 'utf8');
  }
  const nodePathFile = path.join(RUNTIME_DIR, 'node-path.txt');
  try {
    if (!fs.existsSync(nodePathFile) || fs.readFileSync(nodePathFile, 'utf8').trim() !== process.execPath) {
      fs.writeFileSync(nodePathFile, process.execPath + '\n', 'utf8');
    }
  } catch {}
  return RUNNER_SHIM_PATH;
}

function normalizePayload(agent, event, rawPayload) {
  const p = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  const sessionId =
    p.session_id ||
    p.sessionId ||
    p.conversationId ||
    p.conversation_id ||
    p.thread_id ||
    p.threadId ||
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    '';
  const transcriptPath = p.transcript_path || p.transcriptPath || p.rollout_path || '';
  const cwd =
    p.cwd ||
    (Array.isArray(p.workspacePaths) ? p.workspacePaths[0] : '') ||
    (Array.isArray(p.workspace_roots) ? p.workspace_roots[0] : '') ||
    '';
  const prompt = p.prompt || p.lastUserInput || p.user_prompt || '';
  const currentTitle = p.session_name || p.sessionName || p.title || '';
  const invocationNum = typeof p.invocationNum === 'number' ? p.invocationNum : null;
  const terminationReason = String(p.terminationReason || p.stop_reason || p.reason || '');
  const hasError = Boolean(p.error) || /error|fail|cancel|abort|interrupt|max_/i.test(terminationReason);

  let mappedEvent = String(event || '').toLowerCase();
  if (agent === 'antigravity' && mappedEvent === 'stop') {
    if (p.error || /ERROR|USER_CANCELED|MAX_INVOCATIONS|MAX_TOKEN/i.test(terminationReason)) {
      mappedEvent = 'error';
    }
  } else if (mappedEvent === 'stopfailure' || mappedEvent === 'interrupt') {
    mappedEvent = 'error';
  } else if (mappedEvent === 'permission' || mappedEvent === 'permissionrequest') {
    mappedEvent = 'wait';
  } else if (
    mappedEvent === 'userpromptsubmit' ||
    mappedEvent === 'preinvocation' ||
    mappedEvent === 'sessionstart' ||
    mappedEvent === 'beforesubmitprompt' ||
    mappedEvent === 'beforeagent'
  ) {
    mappedEvent = 'start';
  } else if (mappedEvent === 'afteragent') {
    mappedEvent = 'stop';
  }

  return {
    agent,
    event: mappedEvent,
    rawEvent: event,
    sessionId: String(sessionId || ''),
    transcriptPath: String(transcriptPath || ''),
    cwd: String(cwd || ''),
    prompt: String(prompt || ''),
    currentTitle: String(currentTitle || ''),
    invocationNum,
    terminationReason,
    hasError,
  };
}

function shouldRunLlm(event, record, currentRawTitle, config) {
  if (!config?.llm?.enabled) return false;
  if (record?.locked) {
    // Locked title: never rewrite core text, but on stop we may still classify done vs waiting
    return event === 'stop';
  }
  const turns = Array.isArray(config?.llm?.retitleOnTurns) ? config.llm.retitleOnTurns : [1, 3];
  const turnCount = record?.turnCount || 1;
  if (needsChineseRetitle(currentRawTitle)) return true;
  if (event === 'start' && turns.includes(turnCount) && record?.llmTitledTurn !== turnCount) return true;
  if (event === 'stop') {
    if (!record?.llmTitledTurn || record.llmTitledTurn < turnCount && turns.includes(turnCount)) return true;
    // On stop, also run LLM to accurately classify done vs waiting (and refine vague titles)
    return true;
  }
  return false;
}

function spawnAsyncWorker(payloadObj) {
  try {
    const shim = ensureRunnerShim();
    const encoded = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64');
    const child = spawn(process.execPath, ['--no-warnings', shim, 'worker', encoded], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env },
    });
    child.unref();
    return true;
  } catch (err) {
    appendEventLog({ level: 'error', stage: 'spawn-worker', error: String(err?.message || err) });
    return false;
  }
}

function hookSuccessOutput(agent, rawEvent, immediateTitle = '') {
  if (agent === 'antigravity' && String(rawEvent).toLowerCase() === 'stop') {
    return { decision: '' };
  }
  if (agent === 'cursor') {
    const ev = String(rawEvent || '').toLowerCase();
    if (ev === 'beforesubmitprompt' || ev === 'start') {
      return { continue: true };
    }
    return {};
  }
  if (agent === 'gemini') {
    return {};
  }
  if (agent === 'claude' && immediateTitle) {
    const ev = String(rawEvent || '');
    if (ev === 'UserPromptSubmit' || ev === 'SessionStart' || ev.toLowerCase() === 'start') {
      return {
        hookSpecificOutput: {
          hookEventName: ev === 'SessionStart' ? 'SessionStart' : 'UserPromptSubmit',
          sessionTitle: immediateTitle,
        },
      };
    }
  }
  return {};
}

/**
 * Fast synchronous-path hook entrypoint (< 60ms).
 * Immediately updates status prefix & spawns detached async LLM worker if needed.
 */
export async function handleHookEvent(agent, rawEvent, rawPayload) {
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    saveAgyEndpoint(process.env.ANTIGRAVITY_LS_ADDRESS, process.env.ANTIGRAVITY_CSRF_TOKEN);
  }

  const cfg = loadConfig();
  const agentCfg = cfg?.agents?.[agent];
  if (!cfg.enabled || !agentCfg?.enabled) {
    return hookSuccessOutput(agent, rawEvent);
  }

  const info = normalizePayload(agent, rawEvent, rawPayload);
  if (!info.sessionId) {
    return hookSuccessOutput(agent, rawEvent);
  }

  // Antigravity PreInvocation fires before every model call in a turn; only trigger on turn start (0)
  if (agent === 'antigravity' && info.event === 'start' && info.invocationNum !== null && info.invocationNum > 0) {
    return hookSuccessOutput(agent, rawEvent);
  }

  const prev = getSessionRecord(agent, info.sessionId);
  const parsedCurrent = parseTitlePrefix(info.currentTitle);

  // Detect if user manually renamed the session outside our tool
  let locked = Boolean(prev?.locked);
  let knownCore = prev?.coreTitle || '';
  if (parsedCurrent.coreTitle && prev?.lastWrittenCore && parsedCurrent.coreTitle !== prev.lastWrittenCore) {
    // Only treat as manual rename if it looks intentional (Chinese or short non-fallback)
    if (!needsChineseRetitle(parsedCurrent.coreTitle)) {
      knownCore = parsedCurrent.coreTitle;
      locked = true;
    }
  }
  if (!knownCore) {
    if (parsedCurrent.coreTitle && !needsChineseRetitle(parsedCurrent.coreTitle)) {
      knownCore = parsedCurrent.coreTitle;
    } else if (info.prompt) {
      knownCore = extractFallbackCoreTitle(info.prompt, cfg.llm.maxTitleChars);
    } else if (parsedCurrent.coreTitle) {
      knownCore = sanitizeCoreTitle(parsedCurrent.coreTitle, cfg.llm.maxTitleChars);
    }
  }

  const turnCount = info.event === 'start' ? (prev?.turnCount || 0) + 1 : prev?.turnCount || 1;
  const immediateStatus =
    info.event === 'start'
      ? 'running'
      : info.event === 'wait'
        ? 'waiting'
        : info.event === 'error'
          ? 'error'
          : 'done';

  const updatedRec = upsertSessionRecord(agent, info.sessionId, {
    coreTitle: knownCore,
    status: immediateStatus,
    locked,
    turnCount,
    cwd: info.cwd || prev?.cwd || '',
    transcriptPath: info.transcriptPath || prev?.transcriptPath || '',
  });

  const immediateTitle = knownCore
    ? composeTitle(immediateStatus, knownCore, cfg, agentCfg.statusPrefix !== false)
    : '';

  // Immediate lightweight write for non-Claude-UserPromptSubmit events (or when no LLM needed)
  const needsAsync =
    agentCfg.autoRename !== false &&
    (shouldRunLlm(info.event, updatedRec, knownCore || info.currentTitle, cfg) ||
      (!knownCore && (info.event === 'start' || info.event === 'stop')));

  // For Claude UserPromptSubmit we return sessionTitle natively right away;
  // for other events/agents, spawn detached worker so hook NEVER blocks the agent loop!
  if (info.event === 'wait' || info.event === 'error' || !needsAsync) {
    if (immediateTitle && !(agent === 'claude' && info.event === 'start')) {
      spawnAsyncWorker({
        mode: 'apply-only',
        agent,
        event: info.event,
        sessionId: info.sessionId,
        transcriptPath: info.transcriptPath,
        cwd: info.cwd,
        prompt: info.prompt,
        immediateTitle,
        status: immediateStatus,
        coreTitle: knownCore,
      });
    }
  } else {
    // Both immediate status flip + async LLM refinement handled inside detached worker (fast, non-blocking)
    spawnAsyncWorker({
      mode: 'refine',
      agent,
      event: info.event,
      sessionId: info.sessionId,
      transcriptPath: info.transcriptPath,
      cwd: info.cwd,
      prompt: info.prompt,
      immediateTitle,
      status: immediateStatus,
      turnCount,
    });
  }

  return hookSuccessOutput(agent, rawEvent, immediateTitle);
}

/**
 * Detached background worker executed outside the agent's hook timeout window.
 */
export async function runAsyncWorker(job) {
  const cfg = loadConfig();
  const agentCfg = cfg?.agents?.[job.agent];
  if (!cfg.enabled || !agentCfg?.enabled) return;

  const adapter = getAdapter(job.agent);
  const rec = getSessionRecord(job.agent, job.sessionId) || {};

  // Step 1: Immediate status flip (for non-Claude-start) so user sees ⏳/⏸️/❌ quickly
  if (job.mode === 'apply-only') {
    let core = job.coreTitle || rec.coreTitle || '';
    if (!core) {
      const ctx = await adapter.readContext(job.sessionId, job);
      core = parseTitlePrefix(ctx.rawTitle).coreTitle || extractFallbackCoreTitle(ctx.userMessages?.[0] || job.prompt, cfg.llm.maxTitleChars);
    }
    const finalTitle = composeTitle(job.status, core, cfg, agentCfg.statusPrefix !== false);
    if (finalTitle) {
      const wr = await adapter.writeTitle(job.sessionId, finalTitle, job);
      if (wr.ok) {
        upsertSessionRecord(job.agent, job.sessionId, {
          coreTitle: core,
          lastWrittenCore: core,
          lastWrittenTitle: finalTitle,
          status: job.status,
          lastWriteError: '',
        });
      } else {
        upsertSessionRecord(job.agent, job.sessionId, {
          status: rec.lastWrittenTitle ? parseTitlePrefix(rec.lastWrittenTitle).status || rec.status || '' : rec.status || '',
          lastWriteError: wr.error || 'write failed',
        });
      }
      appendEventLog({
        agent: job.agent,
        sessionId: job.sessionId,
        event: job.event,
        action: 'status-only',
        title: finalTitle,
        ok: wr.ok,
        error: wr.error,
      });
    }
    return;
  }

  // Step 2: Mode 'refine'
  // First read context from transcript/DB (with small wait on start/stop so transcript flushes)
  await new Promise((r) => setTimeout(r, job.event === 'stop' ? 350 : 150));

  const ctx = await adapter.readContext(job.sessionId, {
    transcriptPath: job.transcriptPath || rec.transcriptPath,
    cwd: job.cwd || rec.cwd,
    prompt: job.prompt,
    currentTitle: rec.coreTitle,
  });

  const existingParsed = parseTitlePrefix(ctx.rawTitle);
  let locked = Boolean(rec.locked);
  let baseCore = rec.coreTitle || existingParsed.coreTitle || '';
  const canDetectManualRename = Boolean(rec.firstStopDone) || (job.turnCount || rec.turnCount || 1) > 1;
  if (
    canDetectManualRename &&
    existingParsed.coreTitle &&
    rec.lastWrittenCore &&
    existingParsed.coreTitle !== rec.lastWrittenCore &&
    !needsChineseRetitle(existingParsed.coreTitle)
  ) {
    baseCore = existingParsed.coreTitle;
    locked = true;
  }

  // Immediate running flip before waiting for LLM (1~2s)
  if (job.event === 'start' && baseCore && job.agent !== 'claude') {
    const runningTitle = composeTitle('running', baseCore, cfg, agentCfg.statusPrefix !== false);
    if (runningTitle && runningTitle !== ctx.rawTitle) {
      await adapter.writeTitle(job.sessionId, runningTitle, ctx);
    }
  }

  // Run LLM summarization + state inference
  const llmRes = await summarizeTitleAndState(
    {
      userMessages: ctx.userMessages,
      assistantMessage: ctx.assistantMessage,
      currentTitle: existingParsed.coreTitle || rec.coreTitle || '',
      eventHint: job.event,
    },
    cfg,
  );

  // Determine final core title (respect manual lock AND whole-conversation keepTitle stability!)
  let finalCore = baseCore;
  if (locked) {
    finalCore = baseCore || llmRes.title;
  } else if (llmRes.keepTitle && baseCore && !needsChineseRetitle(baseCore)) {
    finalCore = baseCore;
  } else if (agentCfg.autoRename !== false && llmRes.title) {
    finalCore = llmRes.title;
  } else if (!finalCore) {
    finalCore = llmRes.title || extractFallbackCoreTitle(ctx.userMessages?.[0] || job.prompt, cfg.llm.maxTitleChars);
  }

  // Determine final status
  let finalStatus = job.status || 'done';
  if (job.event === 'start') {
    finalStatus = 'running';
  } else if (job.event === 'wait') {
    finalStatus = 'waiting';
  } else if (job.event === 'error') {
    finalStatus = 'error';
  } else if (job.event === 'stop') {
    finalStatus = llmRes.state || heuristicInferFinalState(ctx.assistantMessage, 'stop');
  }

  // Check if a newer event superseded this worker while LLM was running
  const latestRec = getSessionRecord(job.agent, job.sessionId);
  if (job.event === 'start' && latestRec && latestRec.status && latestRec.status !== 'running') {
    // Session already transitioned to done/waiting/error while start-LLM ran -> keep latest status!
    finalStatus = latestRec.status;
  }

  const finalTitle = composeTitle(finalStatus, finalCore, cfg, agentCfg.statusPrefix !== false);
  if (!finalTitle) return;

  const wr = await adapter.writeTitle(job.sessionId, finalTitle, ctx);
  if (wr.ok) {
    upsertSessionRecord(job.agent, job.sessionId, {
      coreTitle: finalCore,
      lastWrittenCore: finalCore,
      lastWrittenTitle: finalTitle,
      status: finalStatus,
      locked,
      firstStopDone: job.event === 'stop' ? true : Boolean(rec.firstStopDone),
      llmTitledTurn: llmRes.source === 'llm' ? job.turnCount || rec.turnCount || 1 : rec.llmTitledTurn || 0,
      cwd: ctx.cwd || rec.cwd || '',
      transcriptPath: ctx.transcriptPath || rec.transcriptPath || '',
      lastWriteError: '',
    });
  } else {
    // Do NOT overwrite lastWrittenCore/lastWrittenTitle/status on write failure,
    // otherwise state.json diverges from the client and triggers false manual-rename locking.
    upsertSessionRecord(job.agent, job.sessionId, {
      status: rec.lastWrittenTitle ? parseTitlePrefix(rec.lastWrittenTitle).status || '' : rec.status || '',
      cwd: ctx.cwd || rec.cwd || '',
      transcriptPath: ctx.transcriptPath || rec.transcriptPath || '',
      lastWriteError: wr.error || 'write failed',
    });
  }

  appendEventLog({
    agent: job.agent,
    sessionId: job.sessionId,
    event: job.event,
    action: llmRes.source,
    model: llmRes.model,
    latencyMs: llmRes.latencyMs,
    status: finalStatus,
    title: finalTitle,
    ok: wr.ok,
    error: wr.error || llmRes.error,
  });
}

export async function listAllSessions({ agent = 'all', status = 'all', query = '', limit = 30 } = {}) {
  const agents = agent && agent !== 'all' ? [agent] : SUPPORTED_AGENTS;
  const unlimited = Number(limit) <= 0;
  const perAgent = unlimited ? 5000 : agent && agent !== 'all' ? limit : Math.max(25, limit);
  const state = loadState();
  const results = [];

  await Promise.all(
    agents.map(async (ag) => {
      try {
        const adapter = getAdapter(ag);
        const list = await adapter.listSessions({ limit: perAgent });
        for (const item of list) {
          const rec = state.sessions[`${ag}:${item.id}`];
          const parsed = parseTitlePrefix(item.title);
          const effectiveStatus = item.status || parsed.status || rec?.status || 'untagged';
          results.push({
            ...item,
            agentLabel: AGENT_LABELS[ag] || ag,
            coreTitle: parsed.coreTitle || item.coreTitle || item.title,
            status: effectiveStatus,
            locked: Boolean(rec?.locked),
            needsRetitle: needsChineseRetitle(item.title),
          });
        }
      } catch (err) {
        appendEventLog({ level: 'warn', agent: ag, action: 'list-error', error: String(err?.message || err) });
      }
    }),
  );

  let filtered = results;
  if (status && status !== 'all') {
    filtered = filtered.filter((s) => s.status === status);
  }
  if (query && String(query).trim()) {
    const q = String(query).trim().toLowerCase();
    filtered = filtered.filter(
      (s) =>
        String(s.title || '').toLowerCase().includes(q) ||
        String(s.cwd || '').toLowerCase().includes(q) ||
        String(s.id || '').toLowerCase().includes(q),
    );
  }
  filtered.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return unlimited ? filtered : filtered.slice(0, limit);
}

export async function renameSession(agent, sessionId, newTitleInput, { status, lock } = {}) {
  const cfg = loadConfig();
  const adapter = getAdapter(agent);
  const rec = getSessionRecord(agent, sessionId) || {};
  const ctx = await adapter.readContext(sessionId, { transcriptPath: rec.transcriptPath });
  const existing = parseTitlePrefix(ctx.rawTitle);
  const inputParsed = parseTitlePrefix(newTitleInput || '');

  const coreTitle = inputParsed.coreTitle || rec.coreTitle || existing.coreTitle;
  const finalStatus =
    status !== undefined
      ? status
      : inputParsed.status || rec.status || existing.status || '';

  const usePrefix = finalStatus && finalStatus !== 'none';
  const finalTitle = composeTitle(finalStatus, coreTitle, cfg, usePrefix);
  if (!finalTitle) {
    return { ok: false, error: 'Title cannot be empty' };
  }

  const wr = await adapter.writeTitle(sessionId, finalTitle, ctx);
  const nextLocked = lock !== undefined ? Boolean(lock) : Boolean(newTitleInput && inputParsed.coreTitle);
  if (wr.ok) {
    upsertSessionRecord(agent, sessionId, {
      coreTitle,
      lastWrittenCore: coreTitle,
      lastWrittenTitle: finalTitle,
      status: finalStatus === 'none' ? '' : finalStatus,
      locked: nextLocked,
      cwd: ctx.cwd || rec.cwd || '',
      transcriptPath: ctx.transcriptPath || rec.transcriptPath || '',
      lastWriteError: '',
    });
  }

  appendEventLog({
    agent,
    sessionId,
    event: 'manual',
    action: 'rename',
    status: finalStatus,
    title: finalTitle,
    locked: nextLocked,
    ok: wr.ok,
    error: wr.error,
  });

  return {
    ok: wr.ok,
    agent,
    sessionId,
    title: finalTitle,
    coreTitle,
    status: finalStatus,
    locked: nextLocked,
    error: wr.error,
  };
}

export async function lockSession(agent, sessionId, locked) {
  const rec = getSessionRecord(agent, sessionId) || {};
  const next = upsertSessionRecord(agent, sessionId, { locked: Boolean(locked) });
  return { ok: true, agent, sessionId, locked: next.locked, coreTitle: next.coreTitle || rec.coreTitle || '' };
}

export async function regenerateSingleSession(agent, sessionId, { apply = true } = {}) {
  const cfg = loadConfig();
  const adapter = getAdapter(agent);
  const rec = getSessionRecord(agent, sessionId) || {};
  const ctx = await adapter.readContext(sessionId, { transcriptPath: rec.transcriptPath });
  const llmRes = await summarizeTitleAndState(
    {
      userMessages: ctx.userMessages,
      assistantMessage: ctx.assistantMessage,
      currentTitle: parseTitlePrefix(ctx.rawTitle).coreTitle,
      forceRetitle: true,
      eventHint: 'stop',
    },
    cfg,
  );
  const status = llmRes.state || 'done';
  const finalTitle = composeTitle(status, llmRes.title, cfg, cfg.agents?.[agent]?.statusPrefix !== false);
  if (!apply) {
    return {
      ok: true,
      dryRun: true,
      agent,
      sessionId,
      oldTitle: ctx.rawTitle,
      newTitle: finalTitle,
      status,
      source: llmRes.source,
    };
  }
  const wr = await adapter.writeTitle(sessionId, finalTitle, ctx);
  if (wr.ok) {
    upsertSessionRecord(agent, sessionId, {
      coreTitle: llmRes.title,
      lastWrittenCore: llmRes.title,
      lastWrittenTitle: finalTitle,
      status,
      locked: false,
      llmTitledTurn: Math.max(1, rec.turnCount || 1),
      cwd: ctx.cwd || rec.cwd || '',
      transcriptPath: ctx.transcriptPath || rec.transcriptPath || '',
      lastWriteError: '',
    });
  }
  appendEventLog({
    agent,
    sessionId,
    event: 'regenerate',
    action: llmRes.source,
    model: llmRes.model,
    status,
    title: finalTitle,
    ok: wr.ok,
    error: wr.error || llmRes.error,
  });
  return {
    ok: wr.ok,
    agent,
    sessionId,
    oldTitle: ctx.rawTitle,
    newTitle: finalTitle,
    status,
    source: llmRes.source,
    error: wr.error || llmRes.error,
  };
}

export async function backfillSessions({
  agent = 'all',
  limit = 15,
  dryRun = true,
  onlyNeedsFix = true,
  includeLocked = false,
  concurrency = 6,
  sessionIds = null,
  onProgress = null,
} = {}) {
  const cfg = loadConfig();
  const unlimited = Number(limit) <= 0;
  const list = await listAllSessions({ agent, limit: unlimited ? 0 : Math.max(limit * 2, 30) });
  let targets = list.filter((s) => !s.offline && (includeLocked || !s.locked));
  if (Array.isArray(sessionIds) && sessionIds.length > 0) {
    const idSet = new Set(sessionIds);
    targets = targets.filter((s) => idSet.has(s.id) || idSet.has(`${s.agent}:${s.id}`));
  } else if (onlyNeedsFix) {
    targets = targets.filter((s) => s.needsRetitle || s.status === 'untagged');
  }
  if (!unlimited) {
    targets = targets.slice(0, Math.min(2000, Math.max(1, Number(limit))));
  }

  // Save rollback snapshot before real batch writes
  let snapshotPath = null;
  if (!dryRun && targets.length > 0) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    snapshotPath = path.join(BACKUPS_DIR, `titles-snapshot-${stamp}.json`);
    atomicWriteJson(snapshotPath, {
      createdAt: new Date().toISOString(),
      count: targets.length,
      items: targets.map((s) => ({
        agent: s.agent,
        sessionId: s.id,
        oldTitle: s.title || '',
        cwd: s.cwd || '',
        transcriptPath: s.transcriptPath || '',
      })),
    });
  }

  // Stage 1: Read context & call LLM concurrently with bounded pool
  const workerCount = Math.max(1, Math.min(12, Number(concurrency) || 6));
  const planned = new Array(targets.length);
  let cursor = 0;
  let doneLlm = 0;

  async function llmWorker() {
    while (true) {
      const idx = cursor++;
      if (idx >= targets.length) break;
      const s = targets[idx];
      try {
        const adapter = getAdapter(s.agent);
        const ctx = await adapter.readContext(s.id, { transcriptPath: s.transcriptPath, cwd: s.cwd, currentTitle: s.title });
        const hasMessages = Boolean(ctx.userMessages && ctx.userMessages.length > 0);
        if (!hasMessages) {
          // If no transcript messages exist, keep existing non-empty title with a status prefix (never ask LLM to hallucinate "暂无对话内容")
          const existingCore = parseTitlePrefix(ctx.rawTitle || s.title || '').coreTitle;
          if (!existingCore) {
            planned[idx] = { ok: true, skipped: true, reason: 'empty', agent: s.agent, sessionId: s.id, oldTitle: s.title || '', newTitle: s.title || '' };
          } else {
            const fallbackSt = s.status && s.status !== 'untagged' ? s.status : 'done';
            const keptTitle = composeTitle(fallbackSt, existingCore, cfg, cfg.agents?.[s.agent]?.statusPrefix !== false);
            planned[idx] = {
              ok: true,
              agent: s.agent,
              sessionId: s.id,
              oldTitle: ctx.rawTitle || s.title || '',
              newTitle: keptTitle,
              coreTitle: existingCore,
              status: fallbackSt,
              source: 'preserved-no-transcript',
              ctx,
            };
          }
        } else {
          let llmRes = await summarizeTitleAndState(
            {
              userMessages: ctx.userMessages,
              assistantMessage: ctx.assistantMessage,
              currentTitle: parseTitlePrefix(ctx.rawTitle).coreTitle,
              forceRetitle: true,
              eventHint: 'stop',
            },
            cfg,
          );
          // One automatic retry if transient HTTP/timeout error
          if (llmRes.source !== 'llm' && cfg.llm?.enabled) {
            await new Promise((r) => setTimeout(r, 600));
            llmRes = await summarizeTitleAndState(
              {
                userMessages: ctx.userMessages,
                assistantMessage: ctx.assistantMessage,
                currentTitle: parseTitlePrefix(ctx.rawTitle).coreTitle,
                forceRetitle: true,
                eventHint: 'stop',
              },
              cfg,
            );
          }
          const isRunningLive = s.runState === 'RUN_STATE_RUNNING';
          const status = isRunningLive ? 'running' : ctx.turnError ? 'error' : llmRes.state || 'done';
          const finalTitle = composeTitle(status, llmRes.title, cfg, cfg.agents?.[s.agent]?.statusPrefix !== false);
          planned[idx] = {
            ok: true,
            agent: s.agent,
            sessionId: s.id,
            oldTitle: ctx.rawTitle || s.title || '',
            newTitle: finalTitle,
            coreTitle: llmRes.title,
            status,
            source: llmRes.source,
            error: llmRes.error,
            ctx,
          };
        }
      } catch (err) {
        planned[idx] = {
          ok: false,
          agent: s.agent,
          sessionId: s.id,
          oldTitle: s.title || '',
          newTitle: '',
          error: String(err?.message || err),
        };
      }
      doneLlm++;
      if (typeof onProgress === 'function' && (doneLlm % 20 === 0 || doneLlm === targets.length)) {
        onProgress({ stage: 'llm', done: doneLlm, total: targets.length });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(workerCount, targets.length || 1) }, () => llmWorker()));

  // Stage 2: Serialized safe write-back (avoids SQLite busy locks & JSONL interleaving)
  const items = [];
  if (dryRun) {
    for (const p of planned) {
      if (!p) continue;
      items.push({
        ok: p.ok,
        dryRun: true,
        skipped: Boolean(p.skipped),
        agent: p.agent,
        sessionId: p.sessionId,
        oldTitle: p.oldTitle,
        newTitle: p.newTitle,
        status: p.status,
        source: p.source,
        error: p.error,
      });
    }
  } else {
    const state = loadState();
    let written = 0;
    for (const p of planned) {
      if (!p) continue;
      if (p.skipped || !p.ok || !p.newTitle) {
        items.push({
          ok: p.ok,
          skipped: Boolean(p.skipped),
          agent: p.agent,
          sessionId: p.sessionId,
          oldTitle: p.oldTitle,
          newTitle: p.newTitle,
          source: p.source,
          error: p.error,
        });
        continue;
      }
      try {
        const adapter = getAdapter(p.agent);
        const wr = await adapter.writeTitle(p.sessionId, p.newTitle, p.ctx);
        if (wr.ok) {
          const key = `${p.agent}:${p.sessionId}`;
          const prev = state.sessions[key] || { createdAt: Date.now(), turnCount: 1 };
          state.sessions[key] = {
            ...prev,
            agent: p.agent,
            sessionId: p.sessionId,
            coreTitle: p.coreTitle,
            lastWrittenCore: p.coreTitle,
            lastWrittenTitle: p.newTitle,
            status: p.status,
            locked: false,
            llmTitledTurn: Math.max(1, prev.turnCount || 1),
            cwd: p.ctx?.cwd || prev.cwd || '',
            transcriptPath: p.ctx?.transcriptPath || prev.transcriptPath || '',
            lastWriteError: '',
            updatedAt: Date.now(),
          };
        }
        items.push({
          ok: wr.ok,
          agent: p.agent,
          sessionId: p.sessionId,
          oldTitle: p.oldTitle,
          newTitle: p.newTitle,
          status: p.status,
          source: p.source,
          error: wr.error || p.error,
        });
      } catch (err) {
        items.push({
          ok: false,
          agent: p.agent,
          sessionId: p.sessionId,
          oldTitle: p.oldTitle,
          newTitle: p.newTitle,
          source: p.source,
          error: String(err?.message || err),
        });
      }
      written++;
      if (typeof onProgress === 'function' && (written % 50 === 0 || written === planned.length)) {
        onProgress({ stage: 'write', done: written, total: planned.length });
      }
    }
    // Single atomic state.json flush at end
    atomicWriteJson(path.join(DATA_DIR, 'state.json'), state);
    appendEventLog({
      agent,
      event: 'backfill',
      action: 'batch',
      title: `批量重算 ${items.filter((x) => x.ok && !x.skipped).length}/${items.length} 条`,
      ok: true,
    });
  }

  return {
    dryRun,
    snapshotPath,
    processed: items.length,
    succeeded: items.filter((x) => x.ok && !x.skipped).length,
    skipped: items.filter((x) => x.skipped).length,
    failed: items.filter((x) => !x.ok).length,
    llmCount: items.filter((x) => x.source === 'llm').length,
    fallbackCount: items.filter((x) => x.source && x.source.startsWith('fallback')).length,
    items,
  };
}

export async function restoreSnapshot(snapshotPath) {
  if (!snapshotPath || !fs.existsSync(snapshotPath)) {
    throw new Error(`Snapshot not found: ${snapshotPath}`);
  }
  const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const items = snap?.items || [];
  const state = loadState();
  let restored = 0;
  let failed = 0;
  for (const it of items) {
    if (!it.oldTitle) continue;
    try {
      const adapter = getAdapter(it.agent);
      const wr = await adapter.writeTitle(it.sessionId, it.oldTitle, { transcriptPath: it.transcriptPath });
      if (wr.ok) {
        restored++;
        const key = `${it.agent}:${it.sessionId}`;
        const parsed = parseTitlePrefix(it.oldTitle);
        if (state.sessions?.[key]) {
          state.sessions[key] = {
            ...state.sessions[key],
            coreTitle: parsed.coreTitle || it.oldTitle,
            lastWrittenCore: parsed.coreTitle || it.oldTitle,
            lastWrittenTitle: it.oldTitle,
            status: parsed.status || '',
            updatedAt: Date.now(),
          };
        }
      } else {
        failed++;
      }
    } catch {
      failed++;
    }
  }
  atomicWriteJson(path.join(DATA_DIR, 'state.json'), state);
  return { ok: failed === 0, total: items.length, restored, failed, snapshotPath };
}
