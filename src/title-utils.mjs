import { PREFIX_PRESETS } from './config.mjs';

const ALL_PREFIX_PATTERNS = [
  { status: 'running', rx: /^(?:⏳|🔄|▶️|\[进行中\]|\[执行中\])\s*/u },
  { status: 'waiting', rx: /^(?:⏸️?|💬|❓|⚠️|\[待确认\]|\[等回复\]|\[暂停\])\s*/u },
  { status: 'done', rx: /^(?:✅|✔️?|☑️?|\[已完成\]|\[完成\])\s*/u },
  { status: 'error', rx: /^(?:❌|🛑|⛔|❗|\[异常\]|\[失败\]|\[中断\])\s*/u },
];

export function parseTitlePrefix(rawTitle) {
  let title = String(rawTitle || '').trim();
  let detectedStatus = '';
  // Strip repeated prefixes if any
  for (let i = 0; i < 3; i++) {
    let matched = false;
    for (const p of ALL_PREFIX_PATTERNS) {
      if (p.rx.test(title)) {
        if (!detectedStatus) detectedStatus = p.status;
        title = title.replace(p.rx, '').trim();
        matched = true;
        break;
      }
    }
    if (!matched) break;
  }
  return { status: detectedStatus, coreTitle: title };
}

export function getPrefixForStatus(status, config) {
  if (!status || status === 'none') return '';
  const presets = PREFIX_PRESETS[config?.prefixStyle] || PREFIX_PRESETS.emoji;
  const map = config?.prefixes || presets;
  return map[status] || presets[status] || '';
}

export function resolveTitleProtection(record, { rawTitle, titleSource } = {}, { fresh = false } = {}) {
  const live = String(rawTitle ?? '');
  const previous = record?.lastWrittenCore || '';
  const ownTitle = live && live === record?.lastWrittenTitle;
  const previousPrefix = previous && record?.lastWrittenTitle?.endsWith(previous)
    ? record.lastWrittenTitle.slice(0, -previous.length) : '';
  let core = live;
  if (previous && (ownTitle || record?.desktopPrefixes?.some(prefix => live === `${prefix} ${previous}`))) core = previous;
  else if (previousPrefix && live.startsWith(previousPrefix)) core = live.slice(previousPrefix.length) || live;
  else if (titleSource === 'automatic') core = parseTitlePrefix(live).coreTitle || live;
  const automatic = titleSource === 'automatic' || (fresh && titleSource === 'prompt');
  const changed = core && core !== (record?.unlockedCore ?? previous);
  const locked = Boolean(record?.locked || (changed && !automatic));
  const saved = record?.coreTitle || previous || '';
  return {
    locked,
    coreTitle: locked ? (automatic && saved ? saved : core || saved) : saved || core,
  };
}

export function composeTitle(status, coreTitle, config, usePrefix = true, preserve = false) {
  const cleanedCore = preserve ? String(coreTitle || '') : sanitizeCoreTitle(coreTitle, config?.llm?.maxTitleChars || 22);
  if (!cleanedCore) return '';
  if (!usePrefix || !status || status === 'none') return cleanedCore;
  const prefix = getPrefixForStatus(status, config);
  return prefix ? `${prefix} ${cleanedCore}` : cleanedCore;
}

export function sanitizeCoreTitle(text, maxChars = 22) {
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
  const limit = Math.max(10, Math.min(40, Number(maxChars) || 22));
  // Weight ASCII chars at 0.55 so mixed CJK + tech terms (Next.js/NVMe/DiskGenius) aren't chopped mid-word
  let acc = 0;
  const chars = Array.from(s);
  const kept = [];
  let truncated = false;
  let nextDroppedChar = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const w = ch.charCodeAt(0) <= 0x7f ? 0.55 : 1;
    if (acc + w > limit) {
      truncated = true;
      nextDroppedChar = ch;
      break;
    }
    acc += w;
    kept.push(ch);
  }
  s = kept.join('');
  // Avoid leaving an unclosed 《 or a genuinely split mid-word ASCII fragment after truncation
  if (truncated) {
    if (/[A-Za-z0-9._-]/.test(nextDroppedChar)) {
      s = s.replace(/[A-Za-z0-9._-]+$/, (m) => (m.length <= 3 ? '' : m));
    }
    const openBook = s.lastIndexOf('《');
    const closeBook = s.lastIndexOf('》');
    if (openBook > closeBook) {
      s = s.slice(0, openBook);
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
  const { coreTitle } = parseTitlePrefix(rawTitle);
  if (!coreTitle) return true;
  if (coreTitle.length <= 2) return true;
  // Detect generic / system / raw path / raw prompt titles
  if (/^(new chat|untitled|session-|# files mentioned|\[orca:|https?:\/\/|[a-z]:\\|\/)/i.test(coreTitle)) {
    return true;
  }
  const cjk = countCjk(coreTitle);
  const enWords = countAsciiWords(coreTitle);
  // Pure English or mostly English multi-word title (e.g. "Optimizing AI Agent Conversation Titles")
  if (cjk === 0 && enWords >= 1) return true;
  if (enWords >= 3 && cjk < 4) return true;
  // Very long raw user prompt pasted as title
  if (Array.from(coreTitle).length > 26) return true;
  return false;
}

/**
 * Deterministic zero-latency fallback title extracted from user prompt text
 * when no Chinese title exists yet (before async LLM finishes).
 */
export function extractFallbackCoreTitle(userText, maxChars = 16) {
  let s = String(userText || '').trim();
  if (!s) return '新对话任务';
  // Strip XML/system wrappers & markdown blocks
  s = s
    .replace(/<system[-_]?(?:reminder|instruction|message)[^>]*>[\s\S]*?<\/system[-_]?(?:reminder|instruction|message)>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[A-Za-z]:\\[^\s"'<>]+/g, ' ')
    .replace(/^#+\s*Files mentioned by the user:[\s\S]*?(?:\n\n|$)/i, ' ')
    .replace(/^\[Orca:[^\]]+\]\s*/i, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip polite openings
  const request = s.replace(/^(你好|您好|请问|麻烦|帮我|帮忙|请你|请帮我|我想|我要|能不能|可以帮我|看一下|看看|试一下)[，,、\s]*/u, '');
  if (request.length > 1) s = request;
  // Take first clause if long
  const firstClause = s.split(/[。！？!?\n]/)[0] || s;
  const cleaned = sanitizeCoreTitle(firstClause, maxChars);
  return cleaned || '新对话任务';
}

/**
 * Fast heuristic to determine whether the assistant's latest reply is waiting
 * for user decision/input vs completed. Used as fallback when LLM is disabled/offline.
 */
export function heuristicInferFinalState(assistantText, eventName = 'stop') {
  if (eventName === 'error' || eventName === 'cancel' || eventName === 'interrupt') {
    return 'error';
  }
  if (eventName === 'wait' || eventName === 'permission') {
    return 'waiting';
  }
  const text = String(assistantText || '').trim();
  if (!text) return 'done';
  if (/^(?:interrupted by user|request cancelled|user canceled|aborted by user)/i.test(text) || /502\s*网络连接被中断|socket hang up/i.test(text)) {
    return 'error';
  }
  const tail = text.slice(-260);
  // Check if clearly asking the user to decide/confirm/provide info
  const waitingHints = [
    /[？?]\s*$/,
    /(你希望|你想|请确认|请告诉我|请选择|要不要|是否需要|可以吗|需要我.*吗|先确认|下一步.*吗)/,
  ];
  const doneHints = [
    /(已完成|已经完成|全部完成|已修复|已更新|已部署|已创建|已验证通过|已经搞定|已解决|总结如下)/,
  ];
  const looksWaiting = waitingHints.some((rx) => rx.test(tail));
  const looksDone = doneHints.some((rx) => rx.test(tail));
  if (looksWaiting && !looksDone) return 'waiting';
  return 'done';
}
