import {
  loadConfig,
  getSessionRecord,
  upsertSessionRecord,
  appendEventLog,
} from '../src/config.mjs';
import {
  parseTitlePrefix,
  resolveTitleProtection,
  composeTitle,
  extractFallbackCoreTitle,
  needsChineseRetitle,
  heuristicInferFinalState,
} from '../src/title-utils.mjs';
import { dshTitleSource } from '../src/adapters/dsh.mjs';
import { summarizeTitleAndState } from '../src/llm.mjs';

export const name = 'dsh-agent-title-sync';
export const inject = ['sessions', 'sessionTitle'];

function extractText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

function collectMessagesFromLog(session) {
  const userMessages = [];
  let lastAssistant = '';
  const log = session?.log || [];
  for (const ev of log) {
    if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
      const t = extractText(ev.data.content ?? ev.data.message?.content);
      if (t) userMessages.push(t);
    } else if (ev.type === 'assistant/message' && ev.data) {
      const t = extractText(ev.data.message?.content ?? ev.data.content);
      if (t) lastAssistant = t;
    }
  }
  return { userMessages, lastAssistant };
}

export function apply(ctx) {
  const inflight = new Map();

  function currentTitle(session, record) {
    const snapshot = ctx.sessionTitle.get(session);
    const rawTitle = snapshot?.title || '';
    const protection = resolveTitleProtection(record, { rawTitle, titleSource: dshTitleSource(snapshot) });
    return { rawTitle, ...protection };
  }

  function writeTitle(session, current, status, core, cfg, extra = {}) {
    const finalTitle = composeTitle(status, core, cfg, cfg.agents.dsh.statusPrefix !== false, current.locked);
    if (!finalTitle) return false;
    try {
      if (ctx.sessions.get(session.id) !== session) return false;
      if ((ctx.sessionTitle.get(session)?.title || '') !== current.rawTitle) return false;
      const limit = ctx.sessionTitle.config?.maxTitleBytes;
      if (current.locked && limit && Buffer.byteLength(finalTitle) > limit) return false;
      if (current.rawTitle !== finalTitle) ctx.sessionTitle.rename(session, finalTitle);
      const written = parseTitlePrefix(finalTitle).coreTitle;
      upsertSessionRecord('dsh', session.id, {
        ...extra,
        coreTitle: current.locked ? core : written,
        lastWrittenCore: current.locked ? core : written,
        lastWrittenTitle: finalTitle,
        locked: current.locked,
        unlockedCore: undefined,
        status,
      });
      return true;
    } catch {
      return false;
    }
  }

  async function refineInBackground(session, eventKind, turnCount) {
    const sid = session.id;
    const rev = Symbol();
    inflight.set(sid, rev);

    try {
      const cfg = loadConfig();
      const agentCfg = cfg?.agents?.dsh;
      if (!cfg.enabled || !agentCfg?.enabled) return;

      const rec = getSessionRecord('dsh', sid) || {};
      const currentSnap = ctx.sessionTitle.get(session);
      const currentRaw = currentSnap?.title || '';
      const parsed = parseTitlePrefix(currentRaw);
      const { userMessages, lastAssistant } = collectMessagesFromLog(session);

      if (userMessages.length === 0) return;

      const llmRes = await summarizeTitleAndState(
        {
          userMessages,
          assistantMessage: lastAssistant,
          currentTitle: parsed.coreTitle || rec.coreTitle || '',
          eventHint: eventKind,
        },
        cfg,
      );

      // Superseded by newer event on this session
      if (inflight.get(sid) !== rev) return;

      const existingCore = rec.coreTitle || parsed.coreTitle || '';
      let core = rec.locked
        ? existingCore
        : llmRes.keepTitle && existingCore && !needsChineseRetitle(existingCore)
          ? existingCore
          : agentCfg.autoRename !== false
            ? llmRes.title
            : existingCore || llmRes.title;

      if (!core) core = extractFallbackCoreTitle(userMessages[0], cfg.llm.maxTitleChars);

      let status = eventKind === 'start' ? 'running' : eventKind === 'error' ? 'error' : llmRes.state || heuristicInferFinalState(lastAssistant, 'stop');
      const latestRec = getSessionRecord('dsh', sid) || {};
      if (eventKind === 'start' && latestRec?.status && latestRec.status !== 'running') {
        status = latestRec.status;
      }

      const current = currentTitle(session, latestRec);
      if (current.locked) core = current.coreTitle;
      const ok = writeTitle(session, current, status, core, cfg, {
        turnCount,
        llmTitledTurn: !current.locked && llmRes.source === 'llm' ? turnCount : latestRec.llmTitledTurn || 0,
        cwd: session.header?.cwd || rec.cwd || '',
      });
      appendEventLog({
        agent: 'dsh',
        sessionId: sid,
        event: eventKind,
        action: `dsh-live-${llmRes.source}`,
        model: llmRes.model,
        latencyMs: llmRes.latencyMs,
        status,
        title: ctx.sessionTitle.get(session)?.title,
        ok,
        error: llmRes.error,
      });
    } catch (err) {
      appendEventLog({
        agent: 'dsh',
        sessionId: sid,
        event: eventKind,
        action: 'dsh-plugin-error',
        error: String(err?.message || err),
      });
    } finally {
      if (inflight.get(sid) === rev) inflight.delete(sid);
    }
  }

  ctx.on('session/event', (session, event) => {
    try {
      const cfg = loadConfig();
      const agentCfg = cfg?.agents?.dsh;
      if (!cfg.enabled || !agentCfg?.enabled) return;

      const sid = session.id;

      if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
        const promptText = extractText(event.data.content);
        if (!promptText) return;
        const rec = getSessionRecord('dsh', sid) || {};
        inflight.delete(sid);
        const current = currentTitle(session, rec);
        let core = current.locked ? current.coreTitle : rec.coreTitle || '';
        if (!core) {
          core = !needsChineseRetitle(current.coreTitle)
            ? current.coreTitle
            : extractFallbackCoreTitle(promptText, cfg.llm.maxTitleChars);
        }

        const turnCount = (rec.turnCount || 0) + 1;
        const ok = writeTitle(session, current, 'running', core, cfg, {
          turnCount,
          cwd: session.header?.cwd || rec.cwd || '',
        });

        const turns = Array.isArray(cfg.llm?.retitleOnTurns) ? cfg.llm.retitleOnTurns : [1, 3];
        if (ok && !current.locked && (needsChineseRetitle(core) || turns.includes(turnCount))) {
          void refineInBackground(session, 'start', turnCount);
        }
      } else if (event.type === 'turn/end') {
        const reasonKind = String(event.data?.reason?.kind || 'completed').toLowerCase();
        const isErr = /error|abort|cancel|fail|max/i.test(reasonKind);
        const rec = getSessionRecord('dsh', sid) || {};
        const turnCount = rec.turnCount || 1;
        if (isErr) {
          inflight.delete(sid);
          const current = currentTitle(session, rec);
          const ok = writeTitle(session, current, 'error', current.coreTitle || rec.coreTitle || '对话任务', cfg);
          appendEventLog({ agent: 'dsh', sessionId: sid, event: 'error', action: 'dsh-live-error', title: ctx.sessionTitle.get(session)?.title, ok });
        } else {
          // Immediately mark done or refine via LLM for done vs waiting + clean Chinese
          void refineInBackground(session, 'stop', turnCount);
        }
      }
    } catch {
      // never disrupt DSH session loop
    }
  });
}
