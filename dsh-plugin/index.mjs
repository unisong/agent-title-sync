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
  composeTitle,
  runningTitle,
  extractFallbackCoreTitle,
  isGreeting,
  titleBudget,
  statusDetail,
  heuristicInferFinalState,
} from '../src/title-utils.mjs';
import { canRetitle, hasGeneratedTitle, resolvePolicy } from '../src/title-policy.mjs';
import { dshActivity, dshTitleSource, isDshInternal } from '../src/adapters/dsh.mjs';
import { PROGRESS_INTERVAL, attentionReason, stageFields } from '../src/progress.mjs';
import { generatedTitleFields, summarizeTitleAndState, titleRuleId } from '../src/llm.mjs';
import { generatedDisplay, modelCurrentTitle, provisionalKeywordTitle } from '../src/naming.mjs';

export const name = 'dsh-agent-title-sync';
export const inject = ['sessions', 'sessionTitle'];
const progressEvents = new Set(['tool/call', 'tool/result', 'todo/write', 'approval/asked', 'approval/decided', 'job/registered', 'job/settled']);

function extractText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

function collectMessagesFromLog(log) {
  const userMessages = [];
  let lastAssistant = '';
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
    const titleSource = changed && statusOnly && source === 'automatic' ? 'unknown' : source;
    const protection = resolvePolicy(record, { rawTitle, titleSource }, cfg);
    if (statusOnly && source === 'automatic' && !record.locked) {
      protection.locked = false;
      protection.lockSource = undefined;
    }
    const own = rawTitle === record.lastWrittenTitle;
    const external = changed && (titleSource !== 'automatic' || protection.locked);
    const beforeCore = own ? record.lastWrittenCore : external ? protection.coreTitle : rawTitle;
    const beforeSource = own ? 'tool' : external ? 'external' : source;
    return { rawTitle, beforeCore, beforeSource, titleSource, ...protection, preserve: protection.locked || statusOnly };
  }

  function displayTitle(current, core, cfg, patch) {
    const showPrefix = cfg.agents.dsh.statusPrefix !== false;
    if (showPrefix && patch.status === 'running' && patch.progress) {
      const title = runningTitle(core, cfg, patch.progress, byteLimit());
      if (title || !current.preserve) return title;
    }
    return composeTitle(patch.statusDetail, core, cfg, showPrefix, true);
  }

  function writeTitle(session, current, core, cfg, record, patch) {
    let title = displayTitle(current, core, cfg, patch);
    if (!title || ctx.sessions.get(session.id) !== session || getSessionRecord('dsh', session.id)?.eventId !== record.eventId) return;
    if ((ctx.sessionTitle.get(session)?.title || '') !== current.rawTitle) return;
    if (Buffer.byteLength(title) > byteLimit()) {
      if (!current.preserve || current.rawTitle !== core) return;
      title = current.rawTitle;
    }
    if (current.rawTitle !== title) title = ctx.sessionTitle.rename(session, title)?.title ?? title;
    const source = patch.titles ? 'model' : current.locked && !record.locked ? 'lock'
      : record.lastWrittenCore === core ? 'status' : 'fallback';
    return upsertSessionRecord('dsh', session.id, {
      ...patch,
      coreTitle: core,
      lastWrittenCore: core,
      lastWrittenTitle: title,
      locked: current.locked,
      lockSource: current.lockSource,
      ...(patch.titles ? { aliasOriginal: patch.aliasOriginal } : current.locked && core !== record.lastWrittenCore ? { aliasOriginal: undefined } : {}),
      ...(current.locked ? { titles: undefined, titleRule: null, lastHookModelError: '', failedTitleTurn: undefined } : {}),
      unlockedCore: undefined,
      lastWriteAt: Date.now(),
      lastWriteError: '',
    }, record.eventId, { history: { source, beforeCore: current.beforeCore, beforeSource: current.beforeSource } });
  }

  async function refineInBackground(session, eventKind, record, cfg, messages) {
    const sid = session.id;
    try {
      const llmRes = await summarizeTitleAndState({
        userMessages: messages.userMessages,
        assistantMessage: messages.lastAssistant,
        currentTitle: modelCurrentTitle(record, record.coreTitle),
        forceRetitle: !hasGeneratedTitle(record),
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
      const detail = latest.waitingForTool ? latest.statusDetail : statusDetail(status, messages.lastAssistant);
      const display = eligible && !llmRes.keepTitle ? generatedDisplay(llmRes.titles, active, 'dsh', detail, latest.cwd, byteLimit()) : {};
      const candidate = display.coreTitle;
      const accepted = eligible && (llmRes.keepTitle || Boolean(candidate));
      const error = llmRes.error || display.error;
      let core = accepted && candidate ? candidate : current.coreTitle;
      if (error && !current.preserve && active.llm.enabled && !hasGeneratedTitle(latest)) {
        const prompt = messages.userMessages.find(message => !isGreeting(message));
        core = provisionalKeywordTitle(core, prompt, active, 'dsh', detail, latest.cwd, byteLimit()) || core;
      }
      const saved = writeTitle(session, current, core, active, latest, {
        status, statusDetail: detail,
        lastHookModelError: error || '', failedTitleTurn: error ? latest.turnCount : undefined,
        progress: status === 'running' ? latest.progress : undefined,
        attentionReason: attentionReason(detail, messages.lastAssistant),
        ...(accepted ? { llmTitledTurn: latest.turnCount } : {}),
        ...(accepted && !llmRes.keepTitle ? { ...generatedTitleFields(llmRes, cfg), aliasOriginal: display.aliasOriginal } : {}),
      });
      appendEventLog({
        agent: 'dsh',
        sessionId: sid,
        event: eventKind,
        action: `dsh-live-${llmRes.source}`,
        model: llmRes.model,
        primaryError: llmRes.primaryError,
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

  function progressTarget(session, event) {
    const cfg = forAgent(loadConfig(), 'dsh');
    if (!cfg.enabled || !cfg.agents.dsh.enabled || !cfg.agents.dsh.statusPrefix || cfg.prefixStyle === 'off' || cfg.protectionMode === 'manual') return;
    const record = getSessionRecord('dsh', session.id);
    if (!record || record.fullyLocked || !record.lastWrittenCore || record.coreTitle !== record.lastWrittenCore ||
        (record.status !== 'running' && !record.waitingForTool)) return;
    const basic = cfg.progressMode === 'basic';
    const clearStage = basic && record.progress;
    const needsResponse = event.type === 'approval/asked' || (event.type === 'tool/call' && event.data?.name === 'ask_user_question');
    if (basic && !clearStage && !record.waitingForTool && !needsResponse) return;
    const current = currentTitle(session, record, cfg);
    if (current.rawTitle !== record.lastWrittenTitle) return;
    return { cfg, record, current, basic, clearStage };
  }

  function updateProgress(session, event, log, { cfg, record, current, basic, clearStage }) {
    const latest = log.at(-1);
    const recorded = latest === event || (event.seq != null && latest?.seq === event.seq);
    const activity = dshActivity(recorded ? log : [...log, event]);
    if (activity?.event !== 'start' || activity.at < (record.lastHookAt || 0) - 5000) return;
    const waiting = activity.progress.waiting;
    const now = Date.now();
    const progress = !waiting && !basic ? stageFields(activity.progress) : undefined;
    if (!waiting && !record.waitingForTool && !clearStage && (!progress || now - (record.lastProgressAt || 0) < PROGRESS_INTERVAL)) return;
    const detail = waiting || 'running';
    const patch = {
      status: waiting ? 'waiting' : 'running', statusDetail: detail, waitingForTool: Boolean(waiting),
      attentionReason: attentionReason(detail), lastProgressAt: now, progress,
    };
    if (!clearStage && detail === record.statusDetail && displayTitle(current, current.coreTitle, cfg, patch) === current.rawTitle) return;
    writeTitle(session, current, current.coreTitle, cfg, record, patch);
  }

  function processSessionEvent(session, event, starting, log) {
    if (ctx.sessions.get(session.id) !== session) return;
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
    const messages = collectMessagesFromLog(log ?? session.log ?? []);
    if (starting && messages.userMessages.at(-1) !== prompt) messages.userMessages.push(prompt);
    if (starting) messages.lastAssistant = '';
    const reason = String(event.data?.reason?.kind || '');
    const interrupted = /abort|cancel|interrupt/i.test(reason);
    const failed = interrupted || /error|fail|max/i.test(reason);
    const status = starting ? 'running' : failed ? 'error' : heuristicInferFinalState(messages.lastAssistant);
    const detail = interrupted ? 'interrupted' : statusDetail(status, messages.lastAssistant);
    const eventKind = starting ? 'start' : failed ? 'error' : 'stop';
    const record = upsertSessionRecord('dsh', sid, {
      eventId: randomUUID(), turnCount, greeting: Boolean(greeting), status, statusDetail: detail,
      lastHookAt: Date.now(), lastHookEvent: eventKind, progress: undefined, lastProgressAt: undefined, waitingForTool: false,
      attentionReason: attentionReason(detail, messages.lastAssistant),
      cwd: session.header?.cwd || previous.cwd || '',
    }, previous.eventId ?? null);
    if (!record) return;
    const budget = titleBudget(cfg, 'dsh', detail, byteLimit());
    const core = current.preserve || (previous.coreTitle && !firstTask) || !prompt
      ? current.coreTitle : extractFallbackCoreTitle(prompt, budget.chars, budget.bytes);
    const saved = writeTitle(session, current, core, cfg, record, { status, statusDetail: detail });
    const missedFirst = starting && previous.lastHookAt && !previous.lastWrittenTitle && !previous.manualAt &&
      !hasGeneratedTitle(previous) && current.titleSource === 'automatic';
    const scheduled = missedFirst || canRetitle(record, cfg, eventKind);
    if (!failed && !current.preserve && !greeting && scheduled && cfg.llm.enabled && messages.userMessages.length &&
        budget.chars > 0 && budget.bytes > 0 && ctx.sessions.get(sid) === session &&
        (saved || (ctx.sessionTitle.get(session)?.title || '') === current.rawTitle)) {
      void refineInBackground(session, eventKind, saved || record, cfg, messages);
    } else {
      appendEventLog({ agent: 'dsh', sessionId: sid, event: eventKind, action: 'dsh-status-only', status, title: saved?.lastWrittenTitle, ok: Boolean(saved) });
    }
  }

  const publications = new WeakMap();
  const turnStarts = new WeakMap();
  ctx.on('session/event', (session, event) => {
    if (isDshInternal(session.header)) return;
    if (event.type === 'turn/start') {
      if (Number.isSafeInteger(event.seq)) turnStarts.set(session, event.seq);
      return;
    }
    const starting = event.type === 'user/message' && event.data?.source?.kind === 'user';
    const progress = progressEvents.has(event.type);
    if (!starting && event.type !== 'turn/end' && !progress) return;
    const report = error => appendEventLog({ agent: 'dsh', sessionId: session.id, event: event.type,
      action: 'dsh-plugin-error', ok: false, error: String(error?.message || error) });
    if (typeof session.readEvents !== 'function') {
      try {
        if (!progress) return processSessionEvent(session, event, starting);
        const target = progressTarget(session, event);
        if (target) updateProgress(session, event, session.log ?? [], target);
      } catch (error) { report(error); }
      return;
    }
    const from = progress ? turnStarts.get(session) ?? 0 : 0;
    const previous = publications.get(session) || Promise.resolve();
    const task = previous.then(async () => {
      if (ctx.sessions.get(session.id) !== session) return;
      const target = progress && progressTarget(session, event);
      if (progress && !target) return;
      const end = Number.isSafeInteger(event.seq) ? event.seq + 1 : undefined;
      const log = await session.readEvents(from, end);
      if (progress) updateProgress(session, event, log, target);
      else processSessionEvent(session, event, starting, log);
    }).catch(report);
    publications.set(session, task);
  });
}
