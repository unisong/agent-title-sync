import { DEFAULT_TITLE_CHARS, DSH_TITLE_BYTES, MAX_TITLE_CHARS, PREFIX_PRESETS } from './config.mjs';
import { KEYWORD_SEPARATOR_PATTERN, resolveKeywordSeparator } from './keyword-separators.mjs';
import { PHASES, planCount } from './progress.mjs';

const ALL_PREFIX_PATTERNS = [
  { status: 'running', rx: /^(?:⏳|🔄|▶️|\[进行中\]|\[执行中\])\s*/u },
  { status: 'waiting', rx: /^(?:⏸️?|💬|❓|⚠️|\[待确认\]|\[等回复\]|\[暂停\])\s*/u },
  { status: 'done', rx: /^(?:✅|✔️?|☑️?|\[已完成\]|\[完成\])\s*/u },
  { status: 'error', rx: /^(?:❌|🛑|⛔|❗|\[异常\]|\[失败\]|\[中断\])\s*/u },
];

const BASE_STATUS = { permission: 'waiting', review: 'waiting', interrupted: 'error' };
const phaseMarkers = { investigate: '🔍', edit: '🔧', test: '🧪', publish: '📦' };
const SIDEBAR_COLUMNS = 38;

function stageMarker(style, marker, phase) {
  if (!Object.hasOwn(PHASES, phase)) return marker;
  const label = PHASES[phase];
  if (style === 'bracket') return `[${label}]`;
  return `${style === 'emoji' ? phaseMarkers[phase] : marker} ${label}`;
}

function markerEntries(style, prefixes = PREFIX_PRESETS[style]) {
  const entries = Object.entries(prefixes).filter(([, marker]) => marker);
  if (prefixes.running) {
    for (const phase of Object.keys(PHASES)) entries.push(['running', stageMarker(style, prefixes.running, phase), true]);
  }
  return entries;
}

const longestFirst = (left, right) => right[1].length - left[1].length;
const DEFAULT_MARKERS = Object.keys(PREFIX_PRESETS).flatMap(style => markerEntries(style)).sort(longestFirst);

function countLength(match) {
  if (!match) return 0;
  const count = planCount({ completed: Number(match[1]), total: Number(match[2]) });
  return count && count === match[0].trim() ? match[0].length : 0;
}

function splitMarker(title, markers, suffix, progressMode) {
  const endCount = suffix ? countLength(/ (\d+)\/(\d+)$/u.exec(title)) : 0;
  for (const [status, marker, stage] of markers) {
    if (suffix) {
      if (title.endsWith(` ${marker}`)) return { status, coreTitle: title.slice(0, -marker.length - 1) };
      const end = title.length - endCount;
      if (endCount && status === 'running' && title.endsWith(` ${marker}`, end)) return { status, coreTitle: title.slice(0, end - marker.length - 1) };
    } else if (title.startsWith(`${marker} `)) {
      const rest = title.slice(marker.length + 1);
      const counted = status === 'running' && (progressMode === 'detailed' || (!progressMode && stage));
      const count = counted ? countLength(/^(\d+)\/(\d+) /u.exec(rest)) : 0;
      return { status, coreTitle: rest.slice(count) };
    }
  }
}

export function isStatusTitle(title, core, requiredStatus) {
  if (!core || !title || title === core) return false;
  const marker = title.endsWith(` ${core}`) ? title.slice(0, -core.length - 1)
    : title.startsWith(`${core} `) ? title.slice(core.length + 1) : '';
  if (!marker) return false;
  const count = countLength(/ (\d+)\/(\d+)$/u.exec(marker));
  const stage = count ? marker.slice(0, -count) : marker;
  return DEFAULT_MARKERS.some(([status, value]) => (!requiredStatus || requiredStatus === status) &&
    (marker === value || (status === 'running' && stage === value)));
}

export function isRunningEcho(record, title, titleSource) {
  const core = record?.lastWrittenCore;
  return Boolean(core && title && titleSource !== 'manual' && record.desktopTurn && record.desktopRunningTitles?.includes(title) &&
    (title === core || title.startsWith(`${core} `) || title.endsWith(` ${core}`)));
}

export function isWrittenTitle(record, title, titleSource) {
  if (!record || !title) return false;
  if (title === record.lastWrittenTitle) return true;
  if (titleSource === 'manual') return false;
  if (isRunningEcho(record, title) || Object.values(record.desktopTitles || {}).includes(title)) return true;
  const core = record.lastWrittenCore;
  return Boolean(core && record.desktopPrefixes?.some(prefix => title === `${prefix} ${core}`));
}

export function parseTitlePrefix(rawTitle, config) {
  let title = String(rawTitle || '').trim();
  let detectedStatus = '';
  const entries = config?.prefixes || PREFIX_PRESETS[config?.prefixStyle];
  const markers = entries ? markerEntries(config.prefixStyle, entries).sort(longestFirst) : DEFAULT_MARKERS;
  const suffix = config?.prefixPosition === 'suffix';
  while (title) {
    const match = splitMarker(title, markers, suffix, config?.progressMode);
    if (match) {
      detectedStatus ||= BASE_STATUS[match.status] || match.status;
      title = match.coreTitle.trim();
      if (config?.prefixStyle === 'custom') break;
      continue;
    }
    if (suffix && detectedStatus) break;
    const legacy = ALL_PREFIX_PATTERNS.find(entry => entry.rx.test(title));
    if (!legacy) break;
    detectedStatus ||= legacy.status;
    title = title.replace(legacy.rx, '').trim();
  }
  return { status: detectedStatus, coreTitle: title };
}

export function getPrefixForStatus(status, config) {
  if (!status || status === 'none' || config?.prefixStyle === 'off') return '';
  const presets = PREFIX_PRESETS[config?.prefixStyle] || PREFIX_PRESETS.emoji;
  const map = config?.prefixes || presets;
  const base = BASE_STATUS[status] || status;
  return map[status] ?? map[base] ?? presets[status] ?? presets[base] ?? '';
}

export function withProgress(config, progress) {
  if (!progress || !['stage', 'detailed'].includes(config.progressMode)) return config;
  const marker = getPrefixForStatus('running', config);
  if (!marker) return config;
  const count = config.progressMode === 'detailed' ? planCount(progress) : '';
  const stage = stageMarker(config.prefixStyle, marker, progress.phase);
  if (stage === marker && !count) return config;
  const running = count ? `${stage} ${count}` : stage;
  return { ...config, prefixes: { ...config.prefixes, running } };
}

export function runningTitle(core, config, progress, byteLimit = Infinity) {
  const modes = config.progressMode === 'detailed' ? ['detailed', 'stage', 'basic'] : [config.progressMode, 'basic'];
  for (const progressMode of modes) {
    const phaseIcon = progressMode !== 'basic' && config.prefixStyle === 'emoji' ? phaseMarkers[progress?.phase] : '';
    if (phaseIcon && String(core || '').startsWith(phaseIcon + ' ')) continue;
    const scoped = withProgress({ ...config, progressMode }, progress);
    const title = composeTitle('running', core, scoped, true, true);
    if (compactSidebar(config) && progressMode !== 'basic' && sidebarColumns(title) > SIDEBAR_COLUMNS) continue;
    if (countGraphemes(title) <= titleWidths(config).standard && Buffer.byteLength(title) <= byteLimit) return title;
  }
  return '';
}

export function resolveTitleProtection(record, { rawTitle, titleSource } = {}, { fresh = false } = {}) {
  const live = String(rawTitle ?? '');
  const previous = record?.lastWrittenCore || '';
  const written = record?.lastWrittenTitle || '';
  let core = live;
  if (previous && isWrittenTitle(record, live, titleSource)) core = previous;
  else if (titleSource !== 'manual' && previous && written !== previous && written.endsWith(previous) && live.startsWith(written.slice(0, -previous.length))) {
    core = live.slice(written.length - previous.length) || live;
  } else if (titleSource !== 'manual' && previous && written !== previous && written.startsWith(previous) && live.endsWith(written.slice(previous.length))) {
    core = live.slice(0, previous.length - written.length) || live;
  } else if (titleSource === 'automatic') core = parseTitlePrefix(live).coreTitle || live;
  const automatic = titleSource === 'automatic' || (fresh && titleSource === 'prompt');
  const manualEdit = titleSource === 'manual' && live !== written && live !== record?.unlockedCore;
  const changed = core && (manualEdit || core !== (record?.unlockedCore ?? previous));
  const locked = Boolean(record?.locked || (changed && !automatic));
  const saved = record?.coreTitle || previous || '';
  return {
    locked,
    coreTitle: locked ? (automatic && saved ? saved : core || saved) : saved || core,
  };
}

export function composeTitle(status, coreTitle, config, usePrefix = true, preserve = false) {
  const cleanedCore = preserve ? String(coreTitle || '') : parseTitlePrefix(coreTitle, config).coreTitle;
  if (!cleanedCore) return '';
  if (!usePrefix || !status || status === 'none') return cleanedCore;
  const prefix = getPrefixForStatus(status, config);
  if (!prefix) return cleanedCore;
  const suffix = config?.prefixPosition === 'suffix';
  if (preserve && (suffix ? cleanedCore.endsWith(` ${prefix}`) : cleanedCore.startsWith(`${prefix} `))) return cleanedCore;
  return suffix ? `${cleanedCore} ${prefix}` : `${prefix} ${cleanedCore}`;
}

export function titleWidths(config) {
  const maximum = Math.max(1, Math.min(MAX_TITLE_CHARS, Number(config?.llm?.maxTitleChars) || DEFAULT_TITLE_CHARS));
  return { short: maximum, standard: maximum, detailed: maximum };
}

export function isKeywordTitle(title) {
  return Boolean(parseKeywordTitle(title));
}

export function parseKeywordTitle(title) {
  if (typeof title !== 'string' || /[|｜、\r\n]/u.test(title)) return null;
  const match = KEYWORD_SEPARATOR_PATTERN.exec(title);
  if (!match) return null;
  const keyword = title.slice(0, match.index).trim();
  const summary = title.slice(match.index + match[0].length).trim();
  if (!keyword || !summary || KEYWORD_SEPARATOR_PATTERN.test(summary) || /[,，;；]/u.test(keyword) || keyword.toLowerCase() === summary.toLowerCase() ||
      [keyword, summary].some(part => !/[\p{L}\p{N}]/u.test(part))) return null;
  return { keyword, summary, separator: match[0] };
}

export function normalizeKeywordTitles(titles, separator) {
  if (!titles || typeof titles !== 'object') return titles;
  const selected = resolveKeywordSeparator(separator);
  return Object.fromEntries(Object.entries(titles).map(([length, title]) => {
    const parsed = parseKeywordTitle(title);
    return [length, parsed ? `${parsed.keyword} ${selected} ${parsed.summary}` : title];
  }));
}

function keywordSummary(label, text) {
  let summary = text.trim().replace(/[。！？!?;；,，、:：]+$/u, '').replace(/\s+/g, ' ');
  if (summary.startsWith(label + ' ')) summary = summary.slice(label.length + 1);
  summary = summary.replace(/(\p{Script=Han})([A-Za-z])/gu, '$1 $2').replace(/([A-Za-z0-9])(\p{Script=Han})/gu, '$1 $2');
  const [verb, subject, ...rest] = summary.split(' ');
  if (/^(明确|确认|澄清|排查|修复|配置|调整|优化|更新|检查)$/u.test(verb) && subject?.toLowerCase() === label.toLowerCase() && rest.length) {
    summary = `${verb} ${rest.join(' ').replace(/^的/u, '')}`;
  }
  return summary.replace(/(\p{Script=Han}) +(?=\p{Script=Han})/gu, '$1').trim();
}

export function formatKeywordTitles(keyword, summaries, widths, separator) {
  if ((keyword != null && typeof keyword !== 'string') || !summaries) return null;
  const selected = resolveKeywordSeparator(separator);
  const candidates = {};
  const labels = new Set();
  for (const length of Object.keys(widths)) {
    const raw = summaries[length];
    if (typeof raw !== 'string' || /[\r\n]/.test(raw)) continue;
    const parts = raw.split(KEYWORD_SEPARATOR_PATTERN).map(part => part.trim());
    const text = parts.pop();
    const label = keyword?.trim() || parts[0];
    if (!label || parts.some(part => part.toLowerCase() !== label.toLowerCase())) continue;
    const summary = keywordSummary(label, text);
    if (!isKeywordTitle(`${label} ${selected} ${summary}`)) continue;
    if ([label, summary].some(part => parseTitlePrefix(part).status || /(?:…|\.{3}|[-:：])$/u.test(part))) continue;
    if (/^["'“”‘’`#*>-]/u.test(label) || /["'“”‘’`]$/u.test(summary)) continue;
    labels.add(label.toLowerCase());
    const compact = summary.replace(/([A-Za-z][\w.-]*[\d.-][\w.-]*) (?:模型|版本|软件|工具)$/u, '$1');
    candidates[length] = [`${label} ${selected} ${summary}`];
    if (compact !== summary && isKeywordTitle(`${label} ${selected} ${compact}`)) candidates[length].push(`${label} ${selected} ${compact}`);
  }
  if (labels.size !== 1) return null;
  const titles = {};
  const order = Object.keys(widths);
  for (const [index, length] of order.entries()) {
    const priority = [...order.slice(0, index + 1).reverse(), ...order.slice(index + 1)];
    titles[length] = priority.flatMap(key => candidates[key] || [])
      .find(candidate => sanitizeCoreTitle(candidate, widths[length]) === candidate) || '';
  }
  return titles;
}

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

export function countGraphemes(text) {
  let count = 0;
  for (const segment of graphemes.segment(String(text ?? ''))) count++;
  return count;
}

function compactSidebar(config) {
  return config?.titleStyle === 'keywords' && config.titleLength === 'short';
}

export function sidebarColumns(text) {
  let columns = 0;
  for (const { segment } of graphemes.segment(String(text ?? ''))) {
    columns += /^[\x20-\x7e·‧•›│]/u.test(segment) ? 1 : 2;
  }
  return columns;
}

export function titleBudget(config, agent, status, byteLimit = agent === 'dsh' ? DSH_TITLE_BYTES : Infinity) {
  const marker = config?.agents?.[agent]?.statusPrefix === false ? '' : getPrefixForStatus(status, config);
  const reserved = marker ? `${marker} ` : '';
  const budget = {
    chars: Math.max(0, titleWidths(config).standard - countGraphemes(reserved)),
    bytes: Math.max(0, byteLimit - Buffer.byteLength(reserved)),
  };
  if (config?.titleStyle === 'keywords') {
    const stage = marker && status === 'running' && ['codex', 'claude', 'dsh'].includes(agent) &&
      ['stage', 'detailed'].includes(config.progressMode);
    const prefix = stage ? stageMarker(config.prefixStyle, marker, 'investigate') + ' ' : reserved;
    budget.sidebarColumns = Math.max(6, SIDEBAR_COLUMNS - sidebarColumns(prefix));
  }
  return budget;
}

const titlePreference = {
  short: ['short', 'standard', 'detailed'],
  standard: ['standard', 'short', 'detailed'],
  detailed: ['detailed', 'standard', 'short'],
};

export function selectDisplayTitle(titles, config, status, usePrefix = true, byteLimit = Infinity) {
  const order = titlePreference[config?.titleLength] || titlePreference.standard;
  const limit = titleWidths(config).standard;
  const candidates = config?.titleStyle === 'keywords' ? normalizeKeywordTitles(titles, config.keywordSeparator) : titles;
  const compact = compactSidebar(config);
  let best = '';
  let keyword;
  for (const key of order) {
    const value = candidates?.[key];
    if (typeof value !== 'string' || !value.trim() || /[\r\n]/u.test(value)) continue;
    const parsed = config?.titleStyle === 'keywords' && parseKeywordTitle(value);
    if (config?.titleStyle === 'keywords' && !parsed) continue;
    const displayed = composeTitle(status, value, config, usePrefix, true);
    if (countGraphemes(displayed) > limit || Buffer.byteLength(displayed) > byteLimit) continue;
    if (!compact) return value;
    keyword ??= parsed.keyword;
    if (parsed.keyword === keyword && (!best || sidebarColumns(value) < sidebarColumns(best))) best = value;
  }
  return best;
}

export function selectTitle(titles, config, fallback = '') {
  return selectDisplayTitle(titles, config, '', false) || sanitizeCoreTitle(fallback, titleWidths(config).standard);
}

export function sanitizeCoreTitle(text, maxChars = DEFAULT_TITLE_CHARS, maxBytes = Infinity) {
  if (maxChars <= 0 || maxBytes <= 0) return '';
  let s = String(text || '');
  // Remove control chars, ANSI escape sequences, quotes, markdown
  s = s
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/^["'“”‘’`#*>\-\s]+/, '')
    .replace(/["'“”‘’`。！？!?;；,，、:\s]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  // Strip outer paired wrapper brackets ONLY if they wrap the entire title
  if ((s.startsWith('【') && s.endsWith('】') && s.indexOf('】') === s.length - 1)) {
    s = s.slice(1, -1).trim();
  }
  // Never strip a balanced opening 《 when matching 》 exists inside the title;
  // only strip orphaned unmatched leading/trailing brackets.
  if (s.startsWith('《') && !s.includes('》')) s = s.slice(1).trim();
  if (s.startsWith('》')) s = s.slice(1).trim();
  if (s.startsWith('】')) s = s.slice(1).trim();
  s = parseTitlePrefix(s).coreTitle;
  const limit = Math.max(1, Math.floor(Number(maxChars) || DEFAULT_TITLE_CHARS));
  const kept = [];
  let bytes = 0;
  let truncated = false;
  let nextDroppedChar = '';
  for (const { segment } of graphemes.segment(s)) {
    if (Number.isFinite(maxBytes)) bytes += Buffer.byteLength(segment);
    if (kept.length >= limit || bytes > maxBytes) {
      truncated = true;
      nextDroppedChar = segment;
      break;
    }
    kept.push(segment);
  }
  s = kept.join('');
  // Avoid leaving an unclosed 《 or a genuinely split mid-word ASCII fragment after truncation
  if (truncated) {
    if (/[A-Za-z0-9._-]/.test(nextDroppedChar)) {
      s = s.replace(/[A-Za-z0-9._-]+$/, '').trim() || s;
    }
    const openBook = s.lastIndexOf('《');
    const closeBook = s.lastIndexOf('》');
    if (openBook > closeBook) {
      s = openBook ? s.slice(0, openBook) : s.slice(1);
    }
  }
  s = s.replace(/[\s,，、\-:：]+$/, '');
  return s;
}

export function countCjk(text) {
  const matches = String(text || '').match(/[\u4e00-\u9fff]/g);
  return matches ? matches.length : 0;
}

export function countAsciiWords(text) {
  const matches = String(text || '').match(/[A-Za-z]{2,}/g);
  return matches ? matches.length : 0;
}

export function needsChineseRetitle(rawTitle) {
  return needsRetitle(rawTitle, 'zh-CN');
}

export function isGreeting(text) {
  const phrase = String(text || '').trim().replace(/[\s\p{P}\p{S}\uFE0F]/gu, '');
  return /^(?:(?:你们?|您|大家)好(?:啊|呀|哦|噢|哇|吗)?|早上好|下午好|晚上好|嗨|哈[喽啰囉]|在吗|测试(?:一下|下|消息|123)?|hello(?:there|world)?|hi|hey|test(?:ing|123)?|ping|こんにちは|こんばんは|안녕(?:하세요)?)$/iu.test(phrase);
}

export function needsRetitle(rawTitle, language = 'zh-CN', maxChars = DEFAULT_TITLE_CHARS) {
  const { coreTitle } = parseTitlePrefix(rawTitle);
  if (!coreTitle || isGreeting(coreTitle) || countGraphemes(rawTitle) > maxChars) return true;
  // Detect generic / system / raw path / raw prompt titles
  if (/^(new chat|untitled|session-|# files mentioned|\[orca:|https?\\?:\/\/|[a-z]:\\|\/)/i.test(coreTitle)) {
    return true;
  }
  if (language === 'en') return !/[a-z]{2}/i.test(coreTitle) || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(coreTitle);
  if (language === 'ko') return !/\p{Script=Hangul}/u.test(coreTitle);
  if (language === 'ja') return !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(coreTitle);
  const summary = parseKeywordTitle(coreTitle)?.summary || coreTitle;
  if (coreTitle.length <= 2 || /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(summary)) return true;
  const cjk = countCjk(coreTitle);
  const enWords = countAsciiWords(coreTitle);
  // Pure English or mostly English multi-word title (e.g. "Optimizing AI Agent Conversation Titles")
  if (cjk === 0) return true;
  if (enWords >= 3 && cjk < 4 && !isKeywordTitle(coreTitle)) return true;
  return false;
}

/**
 * Deterministic zero-latency fallback title extracted from user prompt text
 * when no Chinese title exists yet (before async LLM finishes).
 */
export function extractFallbackCoreTitle(userText, maxChars = DEFAULT_TITLE_CHARS, maxBytes = Infinity) {
  let s = String(userText || '').trim();
  const generic = () => sanitizeCoreTitle('新对话任务', maxChars, maxBytes);
  if (!s) return generic();
  // Strip XML/system wrappers & markdown blocks
  s = s
    .replace(/<system[-_]?(?:reminder|instruction|message)[^>]*>[\s\S]*?<\/system[-_]?(?:reminder|instruction|message)>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/https?\\?:\/\/\S+/gi, ' ')
    .replace(/[A-Za-z]:\\[^\s"'<>]+/g, ' ')
    .replace(/^(?:\/[^\s/]+){2,}\s*/gm, '')
    .replace(/^#+\s*Files mentioned by the user:[\s\S]*?(?:\n\n|$)/i, ' ')
    .replace(/^#+\s*My request:\s*/gim, '')
    .replace(/^\[Orca:[^\]]+\]\s*/i, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip polite openings
  if (!isGreeting(s)) {
    const request = s.replace(/^(?:(?:你好[呀哦啊]?|您好|请问|麻烦|帮我|帮忙|请你|请帮我|我想|我要|能不能|可以帮我|看一下|看看|试一下|hello\b|hi\b)[，,、。！!?？：:\s]*)+/iu, '');
    if (request) s = request;
  }
  // Take first clause if long
  const firstClause = s.split(/[。！？!?\n]/)[0] || s;
  const cleaned = sanitizeCoreTitle(firstClause, maxChars, maxBytes);
  return cleaned || generic();
}

const INTERRUPTION = /interrupted by user|request cancel(?:l)?ed|user cancel(?:l)?ed|aborted by user|用户(?:已|主动)?(?:中断|取消|终止)|已被用户中断/i;
const APPROVAL = /(?:请|需要|等待|待)(?:你|用户)?(?:先)?(?:批准|授权|审批)|permission required|awaiting approval|please (?:approve|authorize)/i;
const REVIEW = /(?<!不|无需|不用|等)(?:请|需要|等待|等(?=你)|待|可以)(?:你|用户)?(?:先)?\s*(?:[pv]\d+(?:\.\d+)*\s*)?(?:本阶段|整阶段|本轮|本次|集中|统一|最终)?(?:验收|审阅|复核)|(?<!not )ready for review|please review/i;
const REVIEW_SCOPE = /(?:本次|本轮|本阶段)交验范围(?:为|是|[：:])/;
const RETRY_PASSED = /(?:重跑|重试|复测|重测|复验|重新(?:运行|执行|测试)|第[二三四五六七八九十2-9]次)(?:\s*[一二三四五六七八九十\d]+\s*次)?(?:后|并|结果)?(?:已|均|都|全部|全部已)?(?:通过|成功)(?!率)|\b(?:rerun|retry|retest)\s+(?:passed|succeeded)\b/i;
const FAILURE = /失败|报错阻塞|连接被中断|请求超时|HTTP\s*[45]\d\d|socket hang up|\b(?:failed|timed out|fatal error)\b/i;
const DELIVERY = /推送|发布|部署|上传|提交|\b(?:push|deploy(?:ment)?|publish)\b/i;
const TEST_RESULT = /本地|复测|重测|测试|\b(?:retest|tests?)\b/i;
const NOT_PASSED = /(?:未能|无法|未|没(?:有)?|不)通过(?=\s*(?:$|[。！？.!?、：:*）)]|(?:全部|所有)?(?:单元|集成|回归|安全|自动化)?(?:测试|检查(?!更新)|校验|验证|验收|审核|评审|审批)|CI\b))/i;
const BLOCKER = /(?:未能|无法)(?:执行|连接|部署|完成|恢复)|(?:依然|依旧|仍然?|最终|至今|当前|目前)(?:失败|报错|无法|未能|(?:未|没有)(?:通过|修复|解决|恢复|完成))|(?:未|没(?:有)?|不)成功|still failing|failed with exit code|did not pass/i;
const TASK_FAILURE = /(?:^|本轮|本次|任务|执行|运行|测试|编译|构建|提交|推送|部署|发布|安装|上传|下载|连接|校验|验收|CI|\d+\s*(?:项|个|次))(?:已|均|全部)?失败(?!率|项|记录|场景|用例|诊断)|\b(?:task|tests?|build|ci|push|deployment|release|installation) failed\b/i;
const CONDITION = /如果|假如|若|倘若|假设|如(?:仍|有|未)|防止|以免|(?:请)?避免|\b(?:if|unless)\b/iu;
const PAST_CONTEXT = /此前|之前|先前|上(?:次|轮|周|个月)|上一(?:轮|个版本)|旧版|当时|曾经|历史|日志(?:显示|记录|包含|中)|仅记录|(?:未|没有)(?:发现|出现|发生)|(?:修复|解决|处理)了|(?:已(?:经)?|主要)(?:修复|解决|处理)(?!的)|\b(?:previously|last time|previous (?:run|turn))\b/i;
const CURRENT_CONTEXT = /当前|目前|现在|本轮|本次|至今|重试|重跑|但|\b(?:now|still|but)\b/i;
const NON_BLOCKING_FAILURE = /(?:历史|此前|之前|日志中|记录|报告|期间|单项|辅助|检查命令|上游)[^。！？!；;\n]{0,100}(?:失败(?:记录|项)?|报错|HTTP\s*[45]\d\d|请求超时|socket hang up|timed out)[^。！？!；;\n]{0,100}(?:正常显示|已(?:记录|归类|处理)|诊断(?:信息)?|不影响(?:结果|发布|本轮)|不是(?:脚本|本轮|任务)错误|结果(?:有效|正确))/i;
const RECOVERED_FAILURE = /(?:失败|报错|error|failed|HTTP\s*[45]\d\d|请求超时|socket hang up|timed out|fatal error)[^。！？!；;\n]{0,100}(?:(?:已|已经|后来|随后|恢复|处理|修复|解决)[^。！？!；;\n]{0,40}(?:修复|解决|通过|成功|恢复|回滚成功|处理)|(?:重试|重跑|复测|重新(?:请求|运行|执行|测试))(?:后|并)?(?:已|均|全部)?(?:通过|成功))(?!率)/i;

function isBlocker(clause) {
  return BLOCKER.test(clause) || NOT_PASSED.test(clause);
}

function failureSignal(clause) {
  return isBlocker(clause) || FAILURE.test(clause) || INTERRUPTION.test(clause);
}

function describesFailureRisk(clause, previous) {
  if (!failureSignal(clause)) return false;
  const text = clause.replace(/^[\s*#>\d.、-]+/u, '');
  const condition = text.search(CONDITION);
  if ((condition >= 0 && !failureSignal(text.slice(0, condition))) || (/^(?:则|就|会|可能|我可以)/u.test(text) && CONDITION.test(previous)) ||
      /(?:失败|报错|未通过)(?:时|的话|的?(?:场景|情景|情况))|常见失败(?:原因|排查)|失败的?常见原因|(?:连续|多次|反复)失败(?:多次)?(?:容易|可能会|会导致|会触发)/u.test(text)) return true;
  if (/^(?:分别是|包括|例如)/u.test(text) && /修复|解决|处理|举例/u.test(previous)) return true;
  if (/不影响(?:当前|本次|本轮|交付|结果|发布)/u.test(text)) return true;
  if (!CURRENT_CONTEXT.test(text) && /失败的?(?:原因|日志)|失败后改用/u.test(text)) return true;
  const history = PAST_CONTEXT.exec(text);
  if (!history || failureSignal(text.slice(0, history.index))) return false;
  const past = text.slice(history.index + history[0].length);
  const current = past.search(CURRENT_CONTEXT);
  return current < 0 || !failureSignal(past.slice(current));
}

export function finalMessageTail(text, limit = 1200) {
  const message = String(text || '').trim();
  if (message.length <= limit) return message;
  const offset = message.length - limit;
  const boundary = message.slice(offset - 1).search(/[。！？!?；;\n，,]|\.(?=\s|$)/u);
  return boundary < 0 ? '' : message.slice(offset + boundary).trimStart();
}

export function statusDetail(status, text = '') {
  if (status !== 'error' && status !== 'waiting') return status;
  const detail = inferFinalDetail(text);
  return BASE_STATUS[detail] === status ? detail : status;
}

export function desktopOutcome(detail, text = '') {
  const inferred = inferFinalDetail(text, 'done', true);
  if (detail === 'done' || inferred === 'error' || inferred === 'interrupted') detail = inferred;
  return { status: BASE_STATUS[detail] || detail, statusDetail: detail };
}

export function heuristicInferFinalState(assistantText, eventName = 'stop', defaultState = 'done') {
  if (['error', 'cancel', 'interrupt', 'interrupted', 'stopfailure'].includes(eventName)) return 'error';
  if (['wait', 'permission', 'review'].includes(eventName)) return 'waiting';
  const detail = inferFinalDetail(assistantText, defaultState);
  return BASE_STATUS[detail] || detail;
}

function inferFinalDetail(assistantText, defaultState = 'done', explicitOnly = false) {
  const tail = finalMessageTail(assistantText).replace(/\]\([^\n)]*\)/g, ']').replace(/\*\*/g, '')
    .replace(/“[^”\n]*”|「[^」\n]*」/gu, quote => failureSignal(quote) ? '…' : quote);
  if (!tail) return 'done';
  const pendingReview = REVIEW_SCOPE.test(tail) && !/(?:已(?:经)?(?:完成|通过)?验收|验收(?:已)?通过|无需验收)/u.test(tail);
  const clauses = tail.replace(/(?:没有|未发现|无)(?:任何|遗留|剩余)?失败(?:测试|用例|项|记录)|(?<!仍|仍然|依旧|最终)失败(?=诊断|记录(?:均|已|都)?正常显示)/gu, '')
    .replace(/(?:模拟(?:数据)?覆盖|测试场景(?:包括|覆盖))[^。！？；;\n，,]{0,100}(?:场景|用例)/gu,
      part => isBlocker(part) ? part : part.replace(/失败(?=、|场景|用例)/gu, ''))
    .replace(/(?<!\d)0\s*(?:项|个|次)?\s*失败|失败(?:次数|项数|数)?\s*[:：]?\s*0(?!\d)|\b0\s+(?:tests?\s+)?failed\b/gi, '')
    .split(/[。！!；;\n，,]+|\.(?=\s|$)/u).map(part => part.trim()).filter(Boolean);
  let resolved = false;
  for (let index = clauses.length - 1; index >= 0; index--) {
    const clause = clauses[index];
    if (/(?:还需要|还要我|是否需要我|有需要|如有需要|如果你愿意|如需|anything else|let me know if)/i.test(clause)) {
      resolved = true;
      continue;
    }
    if (APPROVAL.test(clause)) return 'permission';
    if (REVIEW.test(clause)) return 'review';
    if (/(?:请|需要|等待)(?:你|用户)?(?:先|手动)?(?:选择|确认|提供|告诉我|补充|回复|决定|测试)|(?:确认|选择)后(?:我?才能|我(?:就|再))|please (?:choose|confirm|provide|select)|which (?:one|option)/i.test(clause)) return 'waiting';
    const previous = clauses[index - 1] || '';
    if (NON_BLOCKING_FAILURE.test(clause) || describesFailureRisk(clause, previous) || RECOVERED_FAILURE.test(clause)) {
      resolved = true;
      continue;
    }
    if (isBlocker(clause)) return 'error';
    const priorFailure = FAILURE.test(previous) || isBlocker(previous);
    if (TEST_RESULT.test(clause) && !DELIVERY.test(clause) &&
        ((priorFailure && DELIVERY.test(previous)) || /尚未(?:解决|修复|恢复)/u.test(previous))) continue;
    if (RETRY_PASSED.test(clause) && !FAILURE.test(clause) && !INTERRUPTION.test(clause)) {
      if (priorFailure && !INTERRUPTION.test(previous)) index--;
      resolved = true;
      continue;
    }
    if (/(?:已(?:经)?(?:完成|修复|解决|通过|部署|恢复|更新|创建)|全部通过|测试通过|不再(?:报错|出现|复现)|\b(?:fixed|resolved|passed|succeeded|completed)\b)/i.test(clause)) return pendingReview ? 'review' : 'done';
    if (INTERRUPTION.test(clause)) return 'interrupted';
    if (explicitOnly ? TASK_FAILURE.test(clause) : FAILURE.test(clause)) return 'error';
    if (/[？?]\s*$|你希望|你想|要不要|是否需要|可以吗|先确认|需要我.*吗/.test(clause)) return 'waiting';
  }
  return pendingReview ? 'review' : resolved ? 'done' : defaultState;
}
