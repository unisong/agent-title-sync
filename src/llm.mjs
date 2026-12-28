import { createHash } from 'node:crypto';
import { fallbackModelId, LEGACY_TITLE_DEFAULTS, normalizeModelId } from './config.mjs';
import { resolveKeywordSeparator } from './keyword-separators.mjs';
import {
  countGraphemes,
  sanitizeCoreTitle,
  heuristicInferFinalState,
  extractFallbackCoreTitle,
  isGreeting,
  isKeywordTitle,
  parseKeywordTitle,
  formatKeywordTitles,
  needsRetitle,
  selectTitle,
  sidebarColumns,
  titleWidths,
} from './title-utils.mjs';

const LANGUAGE_RULES = {
  'zh-CN': {
    label: '简体中文',
    rule: '使用简体中文表达，保留必要专有名词及产品名（如 Git、Docker、Redis、Claude、Codex、MCP、API、Next.js）。',
  },
  ja: {
    label: '日本語',
    rule: '自然な日本語で簡潔に要約してください。固有名詞（Git、Docker、API など）以外の英語フレーズは使わないでください。',
  },
  ko: {
    label: '한국어',
    rule: '자연스러운 한국어로 핵심 작업 목표를 요약하세요. 필수 고유명사(Git, Docker, API 등) 외의 영어 구문은 사용하지 마세요.',
  },
  en: {
    label: 'English',
    rule: 'Write a natural English task title in title case or sentence case. Omit file paths and filler greetings.',
  },
};

const TITLE_STYLES = {
  topic: '主题式，突出讨论对象与核心问题，如“数据库连接池超时排查”。',
  action: '行动式，用动词开头说明任务，如“排查数据库连接池超时”。',
  question: '问题式，使用自然疑问句，如“数据库连接池为何超时”。',
  result: '结果式，描述产出或预期效果，未完成时不宣称完成，如“数据库连接池超时修复方案”。',
  natural: '自然表达，使用日常说法，如“解决数据库连接超时的问题”。',
  keywords: '关键词＋项目摘要。keyword 只放一个最能认出这场对话的项目名、产品名或具体主题。优先使用用户使用的名称，保留专有名词大小写。没有明确项目时用讨论对象，切勿猜测。',
  project: '项目式，已知项目或仓库名时将它置于开头，如“Atlas · 连接池优化”，不得虚构名称。',
};

function ruleHash(config, version, limit) {
  const { llm, titleStyle } = config;
  const rules = [version, titleStyle, llm.language, normalizeModelId(llm.model, llm.modelAliases),
    limit, String(llm.customInstruction || '').trim()];
  return createHash('sha256').update(JSON.stringify(rules)).digest('hex');
}

function ruleVersion(config) {
  return config.titleStyle === 'keywords' ? 3 : 2;
}

export function titleRuleId(config) {
  return ruleHash(config, ruleVersion(config), titleWidths(config).standard);
}

export function compatiblePreviewRule(saved, config) {
  if (saved.titleRule === titleRuleId(config)) return true;
  const version = ruleVersion(config);
  if (Number.isInteger(saved.titleLimit) && saved.titleRule === ruleHash(config, version, saved.titleLimit)) return true;
  if (version === 3 && config.titleLength === 'short') return false;
  if (version === 3 && saved.titleRule === ruleHash(config, 2, saved.titleLimit ?? titleWidths(config).standard)) return true;
  return [...LEGACY_TITLE_DEFAULTS, titleWidths(config).standard].some(limit => saved.titleRule === ruleHash(config, 1, limit));
}

export function generatedTitleFields(result, config) {
  return {
    titles: result.titles, titleStyle: config.titleStyle, titleLanguage: config.llm.language,
    titleRule: result.source === 'llm' ? titleRuleId(config) : null,
  };
}

function buildSystemPrompt(language, style) {
  const lang = LANGUAGE_RULES[language] || LANGUAGE_RULES['zh-CN'];
  const structured = style === 'keywords';
  return [
    '你是多 Agent 会话的「全局主线标题摘要器」与「最新轮次状态分类器」。你的唯一职责是根据整场对话历史输出严格 JSON。',
    '',
    '【核心规则】',
    '1. title（全局主线标题）：',
    '   - 必须概括**整场对话自始至终的核心主线目标**，综合「开篇核心诉求 + 中间推进脉络 + 最新进展」进行全局抽象，**严禁只总结最后一轮的顺带追问、支线插曲或零碎确认**！',
    '   - 举例：如果整场对话一直在设计并部署某工具，最后一轮用户顺口问了一句“Node需要升级吗？”，全局主线依然是该工具的开发部署，绝不能把标题改成“评估Node升级”。',
    `   - 目标语言（${lang.label}）：${lang.rule}`,
    '   - 若对话围绕特定作品/书名（如《xxx》）、仓库/工具名或具体项目展开，优先保留该辨识名，避免泛化成“小说创作”“排查问题”等空洞标题。',
    `   - 文字风格（${style}）${TITLE_STYLES[style] || TITLE_STYLES.topic}`,
    '   - 围绕同一主线给出三个独立、完整的候选。short（简洁）用于窄侧栏，只写最能区分任务的一个动作和对象，省略背景、过程和次要步骤，不串联多项任务。standard（标准）自然说明主旨，detailed（详细）适当补充已有上下文。简洁版不要比标准版长，信息有限时可以相同，不凑字、不捏造、不截断。',
    structured
      ? '   - 程序会按设置把 keyword 和 summaries 拼成“关键词＋项目摘要”。summaries 三档只写右侧的一句简短任务摘要，优先以动作开头，说明具体做什么。省略左侧关键词和分隔符，避免名词堆叠。保留区分任务的重要版本、模块或模型名。只提到一个名称时可写“明确需求”，不猜测具体任务。'
      : '   - 仅有寒暄时可写“问候交流”，不要杜撰任务。',
    '   - 不要包含状态图标（如 ✅/⏳）、引号、句号或括号前缀。',
    '2. keepTitle（是否保持当前已有标题不变）：',
    '   - 当当前标题能准确概括整场主线，最新一轮只是细节追问或补充说明时，必须返回 keepTitle=true。仍需基于相同主线生成三档备选。',
    '   - 仅当「当前标题为空 / 语言不符 / 明显偏离整场对话主线（如被某条支线带偏） / 过于笼统（如“看下项目”“修复报错”） / 整场对话真正从咨询推进到了实质实现且需要更准确概括全局」时，才返回 "keepTitle": false 并输出新的全局标题。',
    '3. state（仅依据最新一轮交互判断）：',
    '   - "done"：最新一轮已给出完整答案、完成修改或明确收尾（即使末尾礼貌性问“还需要调整吗”也算 done）；若下方未提供助手回复（例如历史会话仅保留首句摘要），默认返回 "done"，切勿仅因用户首句是疑问句就判为 waiting。',
    '   - "waiting"：最新一轮存在明确助手回复，且助手正在向用户提问、等待用户做方案选择/确认/补充关键信息才能继续。',
    '   - "error"：最新一轮明确失败、报错阻塞或被用户中断（如 "Interrupted by user"、502/超时报错等）。',
    structured
      ? '4. 只输出一行合法 JSON，按此结构填写，示例仅供参考。{"keepTitle":false,"keyword":"数据库","summaries":{"short":"查超时","standard":"修复连接池超时","detailed":"排查连接池超时并优化断线重连"},"state":"done"}'
      : '4. 只输出一行合法 JSON，state 只能选上述三个值之一。格式：{"keepTitle":true,"titles":{"short":"...","standard":"...","detailed":"..."},"state":"done"}。禁止 Markdown 或解释。',
  ].join('\n');
}

function compressText(text, maxLen) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  const head = Math.floor(maxLen * 0.72);
  const tail = maxLen - head - 3;
  return `${s.slice(0, head)}...${tail > 0 ? s.slice(-tail) : ''}`;
}

export function buildConversationArc(userMessages) {
  const cleaned = (userMessages || []).map((m) => String(m || '').trim()).filter(Boolean);
  if (cleaned.length === 0) return { root: '', middle: [], latest: '', totalTurns: 0 };
  if (cleaned.length === 1) {
    return { root: compressText(cleaned[0], 500), middle: [], latest: '', totalTurns: 1 };
  }
  const root = compressText(cleaned[0], 420);
  const latest = compressText(cleaned[cleaned.length - 1], 280);
  const midRaw = cleaned.slice(1, -1);
  // Keep up to 4 representative middle prompts evenly sampled across history
  const middle = [];
  if (midRaw.length <= 4) {
    for (let i = 0; i < midRaw.length; i++) {
      middle.push({ turn: i + 2, text: compressText(midRaw[i], 180) });
    }
  } else {
    const step = (midRaw.length - 1) / 3;
    const picked = new Set();
    for (let k = 0; k < 4; k++) {
      const idx = Math.round(k * step);
      if (!picked.has(idx)) {
        picked.add(idx);
        middle.push({ turn: idx + 2, text: compressText(midRaw[idx], 160) });
      }
    }
  }
  return { root, middle, latest, totalTurns: cleaned.length };
}

function buildUserPrompt({ userMessages, assistantMessage, currentTitle, currentTitleClean, forceRetitle, eventHint, customInstruction, widths, titleBudget, structured, keywordSeparator }) {
  const arc = buildConversationArc(userMessages);
  const parts = [];
  parts.push(`整场对话总轮次：${arc.totalTurns} 轮`);
  if (forceRetitle || !currentTitle) {
    parts.push('任务要求：忽略旧标题，完全基于下方「整场对话全局历史脉络」（以第1轮开篇核心诉求和主要推进轮次为主）重新生成最准确的全局主线标题，返回 keepTitle=false。');
  } else {
    parts.push(
      `当前已有核心标题：${currentTitle}（请严格核对它是否真正概括了第1轮开篇核心诉求及整场对话主线；` +
      (currentTitleClean
        ? '只有当它确实准确代表整场对话全局主线、且最新一轮只是支线/追问时才返回 keepTitle=true；若它其实只反映了某条支线插曲或明显漏掉主线，必须返回 keepTitle=false 并重写！'
        : '该旧标题疑似语言不符/过长/偏题，请返回 keepTitle=false 并重写！') +
      '）',
    );
  }
  if (eventHint) parts.push(`当前触发时机：${eventHint}`);
  const limit = Math.min(widths.standard, titleBudget?.chars ?? widths.standard);
  parts.push(`三档共用一个总长度上限。预留进度标记后，每个标题正文最多 ${limit} 个可见字符，中文、英文、空格和标点都按实际字符计数。`);
  if (Number.isFinite(titleBudget?.bytes)) parts.push(`标题正文的 UTF-8 编码也不能超过 ${titleBudget.bytes} 字节。`);
  if (customInstruction) parts.push(`用户额外偏好：${customInstruction}`);

  parts.push('\n【一、对话全局历史脉络（决定 title 的主线依据）】');
  if (!arc.root) {
    parts.push('（暂无用户消息）');
  } else {
    parts.push(`- [第1轮·开篇核心诉求] ${arc.root}`);
    for (const m of arc.middle) {
      parts.push(`- [第${m.turn}轮·过程推进] ${m.text}`);
    }
    if (arc.latest) {
      parts.push(`- [第${arc.totalTurns}轮·最新用户输入] ${arc.latest}`);
    }
  }

  if (assistantMessage) {
    parts.push('\n【二、最新一轮助手回复（主要用于判断 state 是 done/waiting/error，不要被支线细节带偏全局 title）】');
    const a = String(assistantMessage).trim();
    const snippet = a.length > 750 ? `${a.slice(0, 260)}\n...\n${a.slice(-460)}` : a;
    parts.push(snippet);
  }
  if (structured) {
    parts.push(`\n请返回 keyword 和 summaries。程序会使用“ ${keywordSeparator} ”连接关键词与摘要，标题总长度包含关键词、分隔符和摘要。摘要不重复关键词。长项目名可用对话中已有的简称或明确的讨论对象，不得自造缩写。优先保留完整型号和版本，精简外围描述。若仍超长，用对话中明确的对象和动作概括，不得截断型号。`);
  }
  if (structured && Number.isFinite(titleBudget?.sidebarColumns)) {
    parts.push(`侧栏优先显示主任务。summaries.short 尽量用 4–7 个汉字或相近宽度的短语。含关键词和分隔符的简洁标题建议约 ${titleBudget.sidebarColumns} 个半角宽度，汉字按两个半角估算。项目名长时进一步精简右侧，例如“修复驱动下载”。保留完整项目名，允许为准确表达超出建议宽度。`);
  }
  return parts.join('\n');
}

function readCompletion(choice, allowKeywordText) {
  if (/^(length|max_tokens|max_output_tokens)$/i.test(choice?.finish_reason)) {
    return { error: '模型输出被截断，未取得完整标题' };
  }
  const message = choice?.message;
  if (message?.refusal || choice?.finish_reason === 'content_filter') return { error: '模型未提供可用标题' };
  let content = message?.parsed ?? message?.content;
  if (Array.isArray(content)) {
    content = content.filter(part => ['text', 'output_text'].includes(part?.type) && typeof part.text === 'string')
      .map(part => part.text).join('');
  }
  if (typeof content === 'string') {
    const text = content.trim().replace(/^<think>[\s\S]*?<\/think>\s*/i, '')
      .replace(/^```(?:json|application\/json)?\s*([\s\S]*?)\s*```$/i, '$1').trim();
    if (!text) return { error: '模型未返回 JSON 内容' };
    try {
      content = JSON.parse(text);
    } catch {
      if (allowKeywordText && !/[{}[\]`\r\n]/.test(text) && isKeywordTitle(text)) {
        return { parsed: { title: text } };
      }
      return { error: '模型返回的 JSON 无法解析' };
    }
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) return { error: '模型未返回有效的 JSON 对象' };
  return { parsed: content };
}

function parseJsonResponse(choice, widths, structured, nameOnly, keywordSeparator, context) {
  const { forceRetitle, probe } = context;
  const { parsed, error } = readCompletion(choice, structured && forceRetitle);
  if (error) return { error };
  const keepTitle = parsed.keepTitle ?? (forceRetitle ? parsed.keep_title ?? false : undefined);
  const state = parsed.state ?? (forceRetitle ? heuristicInferFinalState(context.assistantMessage, context.eventHint) : undefined);
  if (typeof keepTitle !== 'boolean') return { error: '模型缺少布尔字段 keepTitle 或字段类型错误' };
  if (!['done', 'waiting', 'error'].includes(state)) return { error: '模型缺少 state 或返回了无效的回合状态' };
  const source = (structured ? parsed.summaries : undefined) ?? parsed.titles ?? parsed.title ?? parsed.summary ?? parsed;
  const variants = typeof source === 'string' ? { standard: source } : {
    short: source.short ?? source.concise,
    standard: source.standard ?? source.normal,
    detailed: source.detailed ?? source.long,
  };
  const complete = value => typeof value === 'string' && value.trim() && !/[\r\n]|(?:…|\.{3})\s*$/u.test(value);
  if (probe && typeof source !== 'string' && !Object.values(variants).every(complete)) {
    return { error: '模型未返回完整的三档候选标题' };
  }
  if (structured) {
    const values = Object.values(variants).filter(value => typeof value === 'string' && value.trim());
    if (!values.length) return { error: '模型缺少有效的 summaries 摘要字段' };
    if (!parsed.keyword && !values.some(isKeywordTitle)) return { error: '模型缺少 keyword 字段或明确的双段标题' };
    let titles = formatKeywordTitles(parsed.keyword, variants, widths, keywordSeparator);
    if (!titles) return { error: '关键词或摘要格式不合要求，需提供一个关键词和一条任务摘要' };
    const label = parseKeywordTitle(titles.detailed)?.keyword;
    if (nameOnly && label && label.toLowerCase() === nameOnly.toLowerCase()) {
      titles = formatKeywordTitles(nameOnly, { short: '待确认', standard: '明确需求', detailed: '确认具体任务和目标' }, widths, keywordSeparator);
    }
    return { keepTitle, titles, state };
  }
  const titles = {};
  let tooLong = false;
  for (const [length, value] of Object.entries(variants)) {
    if (!complete(value) || !/[\p{L}\p{N}]/u.test(value)) continue;
    if (countGraphemes(value.trim()) > widths[length]) {
      tooLong = true;
      continue;
    }
    const title = sanitizeCoreTitle(value, widths[length]);
    if (title) titles[length] = title;
  }
  if (!Object.keys(titles).length && !tooLong) return { error: '模型缺少完整有效的标题字段' };
  titles.standard ||= titles.short || titles.detailed;
  titles.short ||= titles.standard;
  titles.detailed ||= titles.standard;
  return { keepTitle, titles, state };
}

function resolveApiKey(llmCfg, baseUrl) {
  if (llmCfg?.apiKey) return llmCfg.apiKey;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'tokenfactory.nebius.com' || host.endsWith('.tokenfactory.nebius.com') ||
        host === 'studio.nebius.com' || host.endsWith('.studio.nebius.com')) {
      return process.env.NEBIUS_API_KEY || '';
    }
    if (host === 'api.deepseek.com') return process.env.DEEPSEEK_API_KEY || '';
    if (host === 'openrouter.ai') return process.env.OPENROUTER_API_KEY || '';
  } catch {
    // ignore malformed baseUrl
  }
  return '';
}

function summaryTarget({ keyword, separator }, columns) {
  const available = columns - sidebarColumns(keyword + ' ' + separator + ' ');
  return Math.max(6, Math.min(14, available));
}

async function compactSummary(candidate, parts, columns, config, request) {
  const { keyword, summary, separator } = parts;
  const target = summaryTarget(parts, columns);
  if (sidebarColumns(summary) <= target) return candidate;
  const language = LANGUAGE_RULES[config.llm.language] || LANGUAGE_RULES['zh-CN'];
  try {
    const response = await request([
      { role: 'system', content: `只精简侧栏项目名右侧的任务说明。${language.rule} 输入是标题数据。只保留一个具体动作和对象，省去项目名、过程、验收和附带任务。尽量控制在 ${target} 个半角宽度（约 ${Math.floor(target / 2)} 个汉字），保留关键型号和完整语义，必要时可以超出。只返回 JSON {"short":"精简后的任务说明"}。` },
      { role: 'user', content: JSON.stringify({ keyword, summary }) },
    ]);
    if (!response.ok) return candidate;
    const data = await response.json();
    const { parsed } = readCompletion(data?.choices?.[0], false);
    const shortened = formatKeywordTitles(keyword, { short: parsed?.short }, titleWidths(config), separator)?.short;
    return shortened && sidebarColumns(shortened) < sidebarColumns(candidate) ? shortened : candidate;
  } catch {
    return candidate;
  }
}

export async function summarizeTitleAndState(context, config) {
  const llm = config?.llm || {};
  const model = normalizeModelId(llm.model, llm.modelAliases);
  const fallback = context.probe ? '' : fallbackModelId(llm);
  const primary = await summarizeWithModel(context, config, model);
  if (!fallback || !['fallback-http', 'fallback-error', 'fallback-invalid'].includes(primary.source)) return primary;
  const secondary = await summarizeWithModel(context, config, fallback, false);
  return {
    ...secondary,
    primaryError: primary.error,
    latencyMs: primary.latencyMs + secondary.latencyMs,
    ...(secondary.error ? { error: '主模型 ' + primary.error + '，备选模型 ' + secondary.error } : {}),
  };
}

async function summarizeWithModel(context, config, model, allowCompression = true) {
  const llmCfg = config?.llm || {};
  const language = llmCfg.language || 'zh-CN';
  const widths = titleWidths(config);
  const structured = config?.titleStyle === 'keywords';
  const existingCore = String(context.currentTitle || '').trim();
  const chars = context.titleBudget?.chars ?? widths.standard;
  const bytes = context.titleBudget?.bytes ?? Infinity;
  const currentTitleClean = !needsRetitle(existingCore, language, chars) && Buffer.byteLength(existingCore) <= bytes &&
    (!structured || isKeywordTitle(existingCore));
  const messages = (context.userMessages || []).filter(message => typeof message === 'string' && message.trim());
  const primary = messages.find(message => !isGreeting(message)) || messages[0] || existingCore;
  const nameOnly = structured && language === 'zh-CN' && messages.length === 1 && /^[a-z][\w.+-]*$/i.test(primary.trim())
    ? primary.trim() : '';
  const fallbackCore = currentTitleClean ? existingCore : extractFallbackCoreTitle(primary, chars, bytes);
  const fallbackTitles = context.forceRetitle ? {} : { short: fallbackCore, standard: fallbackCore, detailed: fallbackCore };
  const fallbackState = heuristicInferFinalState(context.assistantMessage, context.eventHint);
  const fallback = {
    title: context.forceRetitle ? '' : currentTitleClean ? existingCore : selectTitle(fallbackTitles, config),
    titles: fallbackTitles,
    keepTitle: currentTitleClean,
    state: fallbackState,
    transportOk: false,
    schemaOk: false,
  };

  if (!messages.length) return { ...fallback, source: 'fallback-empty', error: '没有可供生成摘要的用户消息，已保留原名' };
  if (!llmCfg.enabled) {
    return { ...fallback, source: 'fallback-disabled',
      ...(context.forceRetitle ? { error: '重新生成标题需要启用 AI 摘要' } : {}) };
  }
  const keywordSeparator = resolveKeywordSeparator(config?.keywordSeparator);
  if (chars < (structured ? 5 : 1) || bytes < (structured ? 4 + Buffer.byteLength(keywordSeparator) : 1)) {
    return { ...fallback, source: 'fallback-limit', error: '进度标记后没有足够空间容纳标题。请缩短标记或调高标题总字数上限，未调用模型' };
  }

  const baseUrl = String(llmCfg.baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
  const timeoutMs = Math.max(3000, Math.min(60000, Number(llmCfg.timeoutMs) || 15000));

  const userPrompt = buildUserPrompt({
    userMessages: messages,
    assistantMessage: context.assistantMessage,
    currentTitle: existingCore,
    currentTitleClean,
    forceRetitle: Boolean(context.forceRetitle),
    eventHint: context.eventHint,
    customInstruction: llmCfg.customInstruction,
    widths,
    titleBudget: context.titleBudget,
    structured,
    keywordSeparator,
  });

  const headers = { 'Content-Type': 'application/json' };
  const apiKey = resolveApiKey(llmCfg, baseUrl);
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  const request = messages => fetch(`${baseUrl}/chat/completions`, {
    method: 'POST', headers, signal: controller.signal,
    body: JSON.stringify({ model, messages, temperature: 0.15, max_tokens: 2048 }),
  });
  try {
    const resp = await request([
      { role: 'system', content: buildSystemPrompt(language, config.titleStyle || 'topic') },
      { role: 'user', content: userPrompt },
    ]);
    if (!resp.ok) {
      return {
        ...fallback,
        model,
        source: 'fallback-http',
        error: `HTTP ${resp.status}`,
        latencyMs: Date.now() - startedAt,
      };
    }
    const data = await resp.json().catch(error => {
      if (error instanceof SyntaxError && !controller.signal.aborted) return null;
      throw error;
    });
    const parsed = parseJsonResponse(data?.choices?.[0], widths, structured, nameOnly, keywordSeparator, context);
    let candidate = parsed?.titles && selectTitle(parsed.titles, config);
    if (!candidate) {
      return {
        ...fallback, model, transportOk: true, source: 'fallback-invalid',
        error: parsed.error || `完整${structured ? '的“关键词＋项目摘要”' : '标题'}超过当前长度上限 ${widths.detailed} 个字符`,
        latencyMs: Date.now() - startedAt,
      };
    }
    let keepTitle = !context.forceRetitle && parsed.keepTitle && currentTitleClean;
    const columns = context.titleBudget?.sidebarColumns;
    const fits = title => Boolean(title) && countGraphemes(title) <= chars && Buffer.byteLength(title) <= bytes;
    if (structured && config.titleLength === 'short' && Number.isFinite(columns)) {
      if (!fits(candidate)) {
        const usable = Object.entries(parsed.titles).filter(([, title]) => title && fits(title));
        candidate = selectTitle(Object.fromEntries(usable), config) || candidate;
      }
      const parts = parseKeywordTitle(candidate);
      const existing = keepTitle && parseKeywordTitle(existingCore);
      const canShorten = existing && existing.keyword === parts.keyword &&
        sidebarColumns(existing.summary) > summaryTarget(existing, columns);
      if (allowCompression && (!keepTitle || canShorten)) {
        const shortened = await compactSummary(candidate, parts, columns, config, request);
        if (fits(shortened)) {
          candidate = shortened;
          keepTitle = keepTitle && sidebarColumns(existingCore) <= sidebarColumns(candidate);
          parsed.titles.short = candidate;
        }
      }
    }
    if (!keepTitle && !Object.values(parsed.titles).some(fits)) {
      return {
        ...fallback, model, transportOk: true, source: 'fallback-invalid',
        error: '预留进度标记后，全部候选均超过标题长度上限', latencyMs: Date.now() - startedAt,
      };
    }
    const title = keepTitle ? existingCore : candidate;
    const validState = heuristicInferFinalState(context.assistantMessage, context.eventHint, parsed.state);
    return {
      title,
      titles: parsed.titles,
      keepTitle,
      state: validState,
      source: 'llm',
      transportOk: true,
      schemaOk: true,
      model,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ...fallback,
      model,
      source: 'fallback-error',
      error: controller.signal.aborted ? `摘要模型响应超时（${timeoutMs / 1000} 秒）` : String(err?.message || err),
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function listProviderModels({ llm }) {
  const endpoint = new URL(`${llm.baseUrl.trim().replace(/\/+$/, '')}/models`);
  const headers = { Accept: 'application/json' };
  const apiKey = resolveApiKey(llm, endpoint.href);
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const signal = AbortSignal.timeout(25000);
  const models = new Map();
  const cursors = new Set();
  while (true) {
    let response;
    try {
      response = await fetch(endpoint, { headers, signal, redirect: 'error' });
    } catch {
      throw new Error(signal.aborted ? '读取模型列表超时' : '无法连接已保存的模型接口，请检查地址和服务状态');
    }
    if (!response.ok) {
      const reason = [401, 403].includes(response.status) ? '请检查密钥和模型访问权限' : '请检查供应商是否支持 /models';
      throw new Error(`HTTP ${response.status}，${reason}`);
    }
    const page = await response.json().catch(() => null);
    const rows = Array.isArray(page) ? page : page?.data ?? page?.models;
    if (!Array.isArray(rows)) throw new Error('接口返回的模型列表格式无法识别');
    for (const row of rows) {
      const value = typeof row === 'string' ? row : row?.id ?? row?.name;
      if (typeof value !== 'string' || !value.trim()) continue;
      const id = value.trim();
      const label = row.magpie_label || row.display_name;
      models.set(id, typeof label === 'string' && label !== id ? { id, label } : { id });
    }
    if (!page.has_more && !page.next_cursor && !page.nextPageToken) break;
    const cursor = page.nextPageToken || page.next_cursor || page.last_id || rows.at(-1)?.id;
    if (typeof cursor !== 'string' || cursors.has(cursor)) throw new Error('供应商分页信息异常，无法获取完整模型列表');
    cursors.add(cursor);
    endpoint.searchParams.set(page.nextPageToken ? 'pageToken' : page.next_cursor ? 'cursor' : 'after', cursor);
  }
  return [...models.values()];
}

export async function testLlmConnection(config) {
  const res = await summarizeTitleAndState(
    {
      probe: true,
      userMessages: [
        '帮我排查一下数据库连接池超时并优化重连逻辑',
        '顺便问下我本机 Node 版本需要升级吗？',
      ],
      assistantMessage: '本机 Node v24.14.1 仍在 LTS 期内，暂不需要升级。',
      currentTitle: '排查数据库连接池超时并优化重连',
      eventHint: 'stop',
    },
    { ...config, llm: { ...(config?.llm || {}), enabled: true } },
  );
  const topic = /数据库|连接池|重连|database|connection pool|reconnect|データベース|接続|데이터베이스|연결/i;
  const topicOk = res.schemaOk && topic.test(res.title) && topic.test(res.titles.standard);
  return {
    ok: res.schemaOk && topicOk,
    transportOk: res.transportOk,
    schemaOk: res.schemaOk,
    topicOk,
    model: normalizeModelId(config?.llm?.model, config?.llm?.modelAliases),
    baseUrl: config?.llm?.baseUrl || 'http://127.0.0.1:11434/v1',
    sampleTitle: res.title,
    sampleTitles: res.titles,
    keepTitle: res.keepTitle,
    sampleState: res.state,
    latencyMs: res.latencyMs || 0,
    error: res.error || (topicOk ? null : '示例标题偏离数据库连接主题'),
  };
}
