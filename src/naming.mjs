import { DSH_TITLE_BYTES, forAgent, getPreferenceStats, projectKey } from './config.mjs';
import { resolveKeywordSeparator } from './keyword-separators.mjs';
import {
  composeTitle, countGraphemes, extractFallbackCoreTitle, formatKeywordTitles, needsRetitle, parseKeywordTitle,
  parseTitlePrefix, selectDisplayTitle, titleBudget, titleWidths,
} from './title-utils.mjs';

function matchingDirectory(config, cwd) {
  const directory = projectKey(cwd);
  if (!directory) return;
  let selected;
  for (const rule of config.projectAliases || []) {
    const key = projectKey(rule.project);
    if (!key.includes('/') || key.length <= (selected?.key.length || 0)) continue;
    if (key === directory || directory.startsWith(key.endsWith('/') ? key : key + '/')) selected = { ...rule, key };
  }
  return selected;
}

function containsProject(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_.-])${escaped}(?![\\p{L}\\p{N}_.-])`, 'iu').exec(text);
}

export function applyProjectAliases(titles, config, cwd = '') {
  if (!config.projectAliases?.length || !titles) return titles;
  const directory = matchingDirectory(config, cwd);
  const rules = config.projectAliases.filter(rule => !/[\\/]/.test(rule.project))
    .sort((left, right) => right.project.length - left.project.length);
  const folder = directory?.key.split('/').at(-1);
  if (folder) rules.unshift({ project: folder, alias: directory.alias });
  const selectedSeparator = resolveKeywordSeparator(config.keywordSeparator);
  function replace(text) {
    if (typeof text !== 'string' || !text) return text;
    const parsed = parseKeywordTitle(text);
    const structured = Boolean(parsed);
    const label = parsed?.keyword || text;
    const summary = parsed?.summary;
    const separator = config.titleStyle === 'keywords' ? selectedSeparator : parsed?.separator || '·';
    if (structured && directory) return `${directory.alias} ${separator} ${summary}`;
    for (const { project, alias } of rules) {
      const match = containsProject(label, project);
      if (!match) continue;
      const renamed = label.slice(0, match.index) + alias + label.slice(match.index + match[0].length);
      return structured ? `${renamed} ${separator} ${summary}` : renamed;
    }
    return text;
  }
  return Object.fromEntries(Object.entries(titles).map(([key, text]) => [key, replace(text)]));
}

export function generatedDisplay(titles, cfg, agent, detail, cwd, byteLimit = agent === 'dsh' ? DSH_TITLE_BYTES : Infinity) {
  const visible = cfg.agents[agent].statusPrefix !== false;
  const aliased = applyProjectAliases(titles, cfg, cwd);
  const coreTitle = selectDisplayTitle(aliased, cfg, detail, visible, byteLimit) ||
    (aliased !== titles && selectDisplayTitle(titles, cfg, detail, visible, byteLimit));
  if (!coreTitle) {
    const constraint = agent === 'dsh' ? `，DSH 另限 ${byteLimit} 字节` : '';
    return { error: `没有能完整显示的候选，含进度标记最多 ${cfg.llm.maxTitleChars} 字${constraint}。可缩短标记或调高标题总字数上限` };
  }
  const level = aliased !== titles && !Object.values(titles).includes(coreTitle) &&
    Object.keys(aliased).find(key => aliased[key] === coreTitle);
  return { coreTitle, newTitle: composeTitle(detail, coreTitle, cfg, visible, true), ...(level ? { aliasOriginal: titles[level] } : {}) };
}

export function provisionalKeywordTitle(title, prompt, cfg, agent, detail, cwd, byteLimit) {
  if (cfg.titleStyle !== 'keywords' || !prompt) return '';
  const widths = titleWidths(cfg);
  const budget = titleBudget(cfg, agent, detail, byteLimit);
  const task = extractFallbackCoreTitle(prompt, budget.chars, budget.bytes);
  const core = parseTitlePrefix(title, cfg).coreTitle || task;
  const parsed = parseKeywordTitle(core);
  const split = /^([A-Za-z][\w+.-]*|[\p{Script=Han}]{2,12})(?:\s+|[：:]\s*|(?=如何|怎么|怎样))(.+)$/u.exec(core);
  let keyword = parsed?.keyword || split?.[1];
  let summary = parsed?.summary || split?.[2].replace(/^(?:如何|怎么|怎样)/u, '').split(/[，,。！？!?]/u)[0];
  if (!keyword || !prompt.toLowerCase().includes(keyword.toLowerCase()) || /^(?:please|how|what|why|fix|help|帮我|请问)$/iu.test(keyword)) {
    if (!task || (core !== task && core !== prompt.trim())) return '';
    keyword = { en: 'Pending', ja: '要約待ち', ko: '요약 대기' }[cfg.llm.language] || '待摘要';
    const prefix = keyword + ' ' + resolveKeywordSeparator(cfg.keywordSeparator) + ' ';
    summary = extractFallbackCoreTitle(task, budget.chars - countGraphemes(prefix), budget.bytes - Buffer.byteLength(prefix));
  }
  const titles = formatKeywordTitles(keyword, { standard: summary }, widths, cfg.keywordSeparator);
  if (!titles?.standard || needsRetitle(titles.standard, cfg.llm.language, widths.standard)) return '';
  return generatedDisplay(titles, cfg, agent, detail, cwd, byteLimit).coreTitle || '';
}

export function modelCurrentTitle(record, core) {
  if (!core || core !== record?.lastWrittenCore || record.locked) return core;
  if (record.aliasOriginal) return record.aliasOriginal;
  const candidates = Object.values(record.titles || {}).filter(value => typeof value === 'string' && value);
  if (candidates.includes(core)) return core;
  const parsed = parseKeywordTitle(core);
  return candidates.find(title => parsed && parseKeywordTitle(title)?.summary === parsed.summary) || record.titles?.standard || candidates[0] || core;
}

export function preferenceSummary(config, stats = getPreferenceStats()) {
  const suggestions = [];
  function propose(field, options) {
    if (stats.samples < 3) return;
    const match = options.filter(([key]) => stats[key] * 3 >= stats.samples * 2)
      .sort(([left], [right]) => stats[right] - stats[left])[0];
    if (!match || config[field] === match[1]) return;
    const [key, value, reason] = match;
    suggestions.push({ field, value, reason: `${stats.samples} 个会话中有 ${stats[key]} 个${reason}` });
  }
  propose('titleLength', [['shorter', 'short', '缩短了至少 3 字'], ['longer', 'detailed', '增加了至少 3 字']]);
  propose('titleStyle', [['keyword', 'keywords', '使用了关键词分隔符'], ['question', 'question', '采用问句'], ['action', 'action', '以动作开头']]);
  return { stats, suggestions };
}

const normalized = text => {
  const value = String(text || '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
  const parsed = parseKeywordTitle(value);
  return parsed ? `${parsed.keyword}\0${parsed.summary}` : value;
};

export function markDuplicates(rows, config, sessions, savedCandidates) {
  const projects = new Map();
  for (const row of rows) {
    const directory = projectKey(row.cwd);
    const core = normalized(row.coreTitle);
    if (!directory || !core || row.internal) continue;
    if (!projects.has(directory)) projects.set(directory, new Map());
    const groups = projects.get(directory);
    if (!groups.has(core)) groups.set(core, []);
    groups.get(core).push(row);
  }
  for (const groups of projects.values()) {
    const used = new Set(groups.keys());
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      group.sort((left, right) => right.updatedAt - left.updatedAt || String(left.id).localeCompare(String(right.id)) || left.agent.localeCompare(right.agent));
      for (const row of group) {
        row.duplicateSize = group.length;
        const record = sessions[`${row.agent}:${row.id}`];
        const cfg = forAgent(config, row.agent);
        const options = cfg.agents[row.agent];
        if (!record || row.offline || row.locked || row.fullyLocked || record.status === 'running' || row.status === 'running' ||
            (record.variant && record.variant !== row.variant) || record.unlockedCore || record.greeting ||
            row.titleOrigin !== 'tool' || !cfg.enabled || !options.enabled || !options.autoRename ||
            ['manual', 'status-only'].includes(cfg.protectionMode)) {
          row.duplicateReason = '已保留原名';
          continue;
        }
        const cached = record.titleStyle === cfg.titleStyle && record.titleLanguage === cfg.llm.language ? record.titles : undefined;
        const candidates = [cached, savedCandidates(row, cfg)].filter(Boolean);
        for (const titles of candidates) {
          for (const level of ['detailed', 'standard', 'short']) {
            if (!titles[level]) continue;
            const { coreTitle: title, aliasOriginal } = generatedDisplay({ [level]: titles[level] }, cfg, row.agent, row.statusDetail, row.cwd);
            if (!title || used.has(normalized(title))) continue;
            row.duplicateSuggestion = title;
            if (aliasOriginal) row.duplicateOriginal = aliasOriginal;
            used.add(normalized(title));
            break;
          }
          if (row.duplicateSuggestion) break;
        }
        if (!row.duplicateSuggestion) row.duplicateReason = '暂无可区分的候选，可手动改名';
      }
    }
  }
}
