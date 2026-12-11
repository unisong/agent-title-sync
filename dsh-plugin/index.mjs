import {
  loadConfig,
  getSessionRecord,
  upsertSessionRecord,
  appendEventLog,
} from '../src/config.mjs';
import {
  parseTitlePrefix,
  composeTitle,
  extractFallbackCoreTitle,
  needsChineseRetitle,
  heuristicInferFinalState,
} from '../src/title-utils.mjs';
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

  function safeRename(session, newTitle) {
    if (!newTitle) return false;
    try {
      if (ctx.sessions.get(session.id) !== session) return false;
      const current = ctx.sessionTitle.get(session)?.title || '';
      if (current === newTitle) return true;
      ctx.sessionTitle.rename(session, newTitle);
      return true;
    } catch {
      return false;
    }
  }

  async function refineInBackground(session, eventKind, turnCount) {
    const sid = session.id;
    const rev = (inflight.get(sid) || 0) + 1;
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
      const latestRec = getSessionRecord('dsh', sid);
      if (eventKind === 'start' && latestRec?.status && latestRec.status !== 'running') {
        status = latestRec.status;
      }

      const finalTitle = composeTitle(status, core, cfg, agentCfg.statusPrefix !== false);
      const ok = safeRename(session, finalTitle);
      upsertSessionRecord('dsh', sid, {
        coreTitle: core,
        lastWrittenCore: core,
        lastWrittenTitle: finalTitle,
        status,
        turnCount,
        llmTitledTurn: llmRes.source === 'llm' ? turnCount : rec.llmTitledTurn || 0,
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
        title: finalTitle,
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
        const currentRaw = ctx.sessionTitle.get(session)?.title || '';
        const parsed = parseTitlePrefix(currentRaw);

        // Detect manual rename
        let locked = Boolean(rec.locked);
        let core = rec.coreTitle || '';
        if (parsed.coreTitle && rec.lastWrittenCore && parsed.coreTitle !== rec.lastWrittenCore && !needsChineseRetitle(parsed.coreTitle)) {
          core = parsed.coreTitle;
          locked = true;
        }
        if (!core) {
          core = !needsChineseRetitle(parsed.coreTitle)
            ? parsed.coreTitle
            : extractFallbackCoreTitle(promptText, cfg.llm.maxTitleChars);
        }

        const turnCount = (rec.turnCount || 0) + 1;
        const runningTitle = composeTitle('running', core, cfg, agentCfg.statusPrefix !== false);
        upsertSessionRecord('dsh', sid, {
          coreTitle: core,
          lastWrittenCore: core,
          lastWrittenTitle: runningTitle,
          status: 'running',
          locked,
          turnCount,
          cwd: session.header?.cwd || rec.cwd || '',
        });
        safeRename(session, runningTitle);

        const turns = Array.isArray(cfg.llm?.retitleOnTurns) ? cfg.llm.retitleOnTurns : [1, 3];
        if (!locked && (needsChineseRetitle(core) || turns.includes(turnCount))) {
          void refineInBackground(session, 'start', turnCount);
        }
      } else if (event.type === 'turn/end') {
        const reasonKind = String(event.data?.reason?.kind || 'completed').toLowerCase();
        const isErr = /error|abort|cancel|fail|max/i.test(reasonKind);
        const rec = getSessionRecord('dsh', sid) || {};
        const turnCount = rec.turnCount || 1;
        const currentRaw = ctx.sessionTitle.get(session)?.title || '';
        const core = rec.coreTitle || parseTitlePrefix(currentRaw).coreTitle;

        if (isErr) {
          const errTitle = composeTitle('error', core || '对话任务', cfg, agentCfg.statusPrefix !== false);
          upsertSessionRecord('dsh', sid, { status: 'error', lastWrittenTitle: errTitle });
          safeRename(session, errTitle);
          appendEventLog({ agent: 'dsh', sessionId: sid, event: 'error', action: 'dsh-live-error', title: errTitle, ok: true });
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
