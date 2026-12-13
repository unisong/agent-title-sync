import { randomUUID } from 'node:crypto';
import {
  DSH_TITLE_BYTES,
  loadConfig,
  forAgent,
  getSessionRecord,
  upsertSessionRecord,
  appendEventLog,
} from '../src/config.mjs';
import {
  resolveTitleProtection,
  composeTitle,
  extractFallbackCoreTitle,
  isGreeting,
  selectDisplayTitle,
  titleBudget,
  statusDetail,
  heuristicInferFinalState,
} from '../src/title-utils.mjs';
import { dshTitleSource } from '../src/adapters/dsh.mjs';
import { generatedTitleFields, summarizeTitleAndState, titleRuleId } from '../src/llm.mjs';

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
      if (t) {
        userMessages.push(t);
        lastAssistant = '';
      }
    } else if (ev.type === 'assistant/message' && ev.data) {
      const t = extractText(ev.data.message?.content ?? ev.data.content);
      if (t) lastAssistant = t;
    }
  }
  return { userMessages, lastAssistant };
}

export function apply(ctx) {
  const byteLimit = () => ctx.sessionTitle.config?.maxTitleBytes || DSH_TITLE_BYTES;

  function currentTitle(session, record, cfg) {
    const snapshot = ctx.sessionTitle.get(session);
    const rawTitle = snapshot?.title || '';
    const changed = record.lastWrittenTitle && rawTitle !== record.lastWrittenTitle;
    const statusOnly = cfg.protectionMode === 'status-only' || cfg.agents.dsh.autoRename === false;
    const source = dshTitleSource(snapshot);
    const titleSource = changed && (cfg.protectionMode === 'strict' || statusOnly) ? 'unknown' : source;
    const protection = resolveTitleProtection(record, { rawTitle, titleSource });
    if (statusOnly && source === 'automatic') protection.locked = Boolean(record.locked);
    return { rawTitle, ...protection, preserve: protection.locked || statusOnly };
  }

  function writeTitle(session, current, core, cfg, record, patch) {
    const title = composeTitle(patch.statusDetail, core, cfg, cfg.agents.dsh.statusPrefix !== false, true);
    if (!title || ctx.sessions.get(session.id) !== session) return;
    if ((ctx.sessionTitle.get(session)?.title || '') !== current.rawTitle) return;
    if (Buffer.byteLength(title) > byteLimit()) return;
    if (current.rawTitle !== title) ctx.sessionTitle.rename(session, title);
    return upsertSessionRecord('dsh', session.id, {
      ...patch,
      coreTitle: core,
      lastWrittenCore: core,
      lastWrittenTitle: title,
      locked: current.locked,
      ...(current.locked ? { titles: undefined, titleRule: null } : {}),
      unlockedCore: undefined,
      lastWriteError: '',
    }, record.eventId);
  }

  async function refineInBackground(session, eventKind, record, cfg, messages) {
    const sid = session.id;
    try {
      const llmRes = await summarizeTitleAndState({
        userMessages: messages.userMessages,
        assistantMessage: messages.lastAssistant,
        currentTitle: record.coreTitle,
        forceRetitle: !record.llmTitledTurn,
        eventHint: eventKind,
        titleBudget: titleBudget(cfg, 'dsh', record.statusDetail, byteLimit()),
      }, cfg);
      const latest = getSessionRecord('dsh', sid);
      if (!latest || latest.eventId !== record.eventId || latest.fullyLocked) return;
      const active = forAgent(loadConfig(), 'dsh');
      if (!active.enabled || !active.agents.dsh.enabled || active.protectionMode === 'manual') return;
      const current = currentTitle(session, latest, active);
      const eligible = !current.preserve && active.llm.enabled && llmRes.source === 'llm' && titleRuleId(cfg) === titleRuleId(active);
      const status = eventKind === 'stop' && eligible ? llmRes.state : latest.status;
      const detail = statusDetail(status, messages.lastAssistant);
      const candidate = eligible && !llmRes.keepTitle
        ? selectDisplayTitle(llmRes.titles, active, detail, active.agents.dsh.statusPrefix !== false, byteLimit()) : '';
      const accepted = eligible && (llmRes.keepTitle || Boolean(candidate));
      const core = accepted && candidate ? candidate : current.coreTitle;
      const saved = writeTitle(session, current, core, active, latest, {
        status, statusDetail: detail,
        ...(accepted ? { llmTitledTurn: latest.turnCount } : {}),
        ...(accepted && !llmRes.keepTitle ? generatedTitleFields(llmRes, cfg) : {}),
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
        ok: Boolean(saved) && !llmRes.error && (!eligible || accepted),
        error: llmRes.error || (eligible && !accepted ? `完整标题及进度标记超过字符上限或 DSH 的 ${byteLimit()} 字节限制` : undefined),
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
      const starting = event.type === 'user/message' && event.data?.source?.kind === 'user';
      if (!starting && event.type !== 'turn/end') return;
      const cfg = forAgent(loadConfig(), 'dsh');
      if (!cfg.enabled || !cfg.agents.dsh.enabled || cfg.protectionMode === 'manual') return;
      const sid = session.id;
      const previous = getSessionRecord('dsh', sid) || {};
      if (previous.fullyLocked) return;
      const prompt = starting ? extractText(event.data.content ?? event.data.message?.content) : '';
      if (starting && !prompt) return;
      const current = currentTitle(session, previous, cfg);
      const greeting = starting ? (!previous.turnCount || previous.greeting) && isGreeting(prompt) : previous.greeting;
      const firstTask = starting && previous.greeting && !greeting;
      const turnCount = starting ? (firstTask ? 1 : (previous.turnCount || 0) + 1) : previous.turnCount || 1;
      const messages = collectMessagesFromLog(session);
      if (starting && messages.userMessages.at(-1) !== prompt) messages.userMessages.push(prompt);
      if (starting) messages.lastAssistant = '';
      const reason = String(event.data?.reason?.kind || '');
      const interrupted = /abort|cancel|interrupt/i.test(reason);
      const failed = interrupted || /error|fail|max/i.test(reason);
      const status = starting ? 'running' : failed ? 'error' : heuristicInferFinalState(messages.lastAssistant);
      const detail = interrupted ? 'interrupted' : statusDetail(status, messages.lastAssistant);
      const record = upsertSessionRecord('dsh', sid, {
        eventId: randomUUID(), turnCount, greeting: Boolean(greeting), status, statusDetail: detail,
        cwd: session.header?.cwd || previous.cwd || '',
      }, previous.eventId ?? null);
      if (!record) return;
      const budget = titleBudget(cfg, 'dsh', detail, byteLimit());
      const core = current.preserve || (previous.coreTitle && !firstTask) || !prompt
        ? current.coreTitle : extractFallbackCoreTitle(prompt, budget.chars, budget.bytes);
      const saved = writeTitle(session, current, core, cfg, record, { status, statusDetail: detail });
      const eventKind = starting ? 'start' : failed ? 'error' : 'stop';
      const scheduled = record.llmTitledTurn !== turnCount &&
        (turnCount === 1 || record.unlockedCore !== undefined || cfg.llm.retitleOnTurns?.includes(turnCount));
      if (!failed && !current.preserve && !greeting && scheduled && cfg.llm.enabled && messages.userMessages.length &&
          budget.chars > 0 && budget.bytes > 0 && ctx.sessions.get(sid) === session &&
          (saved || (ctx.sessionTitle.get(session)?.title || '') === current.rawTitle)) {
        void refineInBackground(session, eventKind, saved || record, cfg, messages);
      } else {
        appendEventLog({ agent: 'dsh', sessionId: sid, event: eventKind, action: 'dsh-status-only', status, title: saved?.lastWrittenTitle, ok: Boolean(saved) });
      }
    } catch {
      // never disrupt DSH session loop
    }
  });
}
