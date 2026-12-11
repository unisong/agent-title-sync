import { normalizeModelId } from './config.mjs';
import {
  sanitizeCoreTitle,
  heuristicInferFinalState,
  extractFallbackCoreTitle,
  needsChineseRetitle,
} from './title-utils.mjs';

const LANGUAGE_RULES = {
  'zh-CN': {
    label: '简体中文',
    rule: '强制纯简体中文表达（6~16 个汉字）：除极短的必要专有名词/产品名（如 Git、Docker、Redis、Claude、Codex、MCP、API、Next.js）外，严禁出现英文短语或整句英文。',
  },
  ja: {
    label: '日本語',
    rule: '自然な日本語（8〜18文字程度）で簡潔に要約してください。固有名詞（Git、Docker、API など）以外の英語フレーズは使わないでください。',
  },
  ko: {
    label: '한국어',
    rule: '자연스러운 한국어(8~18자)로 핵심 작업 목표를 요약하세요. 필수 고유명사(Git, Docker, API 등) 외의 영어 구문은 사용하지 마세요.',
  },
  en: {
    label: 'English',
    rule: 'Write a crisp, natural English task title (3 to 6 words, title case or sentence case, no file paths or filler greetings).',
  },
};

function buildSystemPrompt(language = 'zh-CN') {
  const lang = LANGUAGE_RULES[language] || LANGUAGE_RULES['zh-CN'];
  return [
    '你是多 Agent 会话的「全局主线标题摘要器」与「最新轮次状态分类器」。你的唯一职责是根据整场对话历史输出严格 JSON。',
    '',
    '【核心规则】',
    '1. title（全局主线标题）：',
    '   - 必须概括**整场对话自始至终的核心主线目标**，综合「开篇核心诉求 + 中间推进脉络 + 最新进展」进行全局抽象，**严禁只总结最后一轮的顺带追问、支线插曲或零碎确认**！',
    '   - 举例：如果整场对话一直在设计并部署某工具，最后一轮用户顺口问了一句“Node需要升级吗？”，全局主线依然是该工具的开发部署，绝不能把标题改成“评估Node升级”。',
    `   - 目标语言（${lang.label}）：${lang.rule}`,
    '   - 若对话围绕特定作品/书名（如《xxx》）、仓库/工具名或具体项目展开，优先保留该辨识名，避免泛化成“小说创作”“排查问题”等空洞标题。',
    '   - 总长度严格控制在字数上限以内（尽量精炼在 8~16 字，宁短勿截断），必须是完整自然的短语，不要照抄寒暄、文件路径或报错堆栈。',
    '   - 不要包含状态图标（如 ✅/⏳）、引号、句号或括号前缀。',
    '2. keepTitle（是否保持当前已有标题不变）：',
    '   - 当「当前已有标题」已经是规范的目标语言短语、且能准确概括整场对话的全局主线，而最新一轮只是细节追问、顺带插曲或补充说明时，必须返回 "keepTitle": true，并把原核心标题填回 title。',
    '   - 仅当「当前标题为空 / 语言不符 / 明显偏离整场对话主线（如被某条支线带偏） / 过于笼统（如“看下项目”“修复报错”） / 整场对话真正从咨询推进到了实质实现且需要更准确概括全局」时，才返回 "keepTitle": false 并输出新的全局标题。',
    '3. state（仅依据最新一轮交互判断）：',
    '   - "done"：最新一轮已给出完整答案、完成修改或明确收尾（即使末尾礼貌性问“还需要调整吗”也算 done）；若下方未提供助手回复（例如历史会话仅保留首句摘要），默认返回 "done"，切勿仅因用户首句是疑问句就判为 waiting。',
    '   - "waiting"：最新一轮存在明确助手回复，且助手正在向用户提问、等待用户做方案选择/确认/补充关键信息才能继续。',
    '   - "error"：最新一轮明确失败、报错阻塞或被用户中断（如 "Interrupted by user"、502/超时报错等）。',
    '4. 只输出一行合法 JSON，格式：{"keepTitle":true,"title":"...","state":"done|waiting|error"}，禁止输出 Markdown 代码块或任何解释。',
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

function buildUserPrompt({ userMessages, assistantMessage, currentTitle, currentTitleClean, forceRetitle, eventHint, customInstruction, maxChars }) {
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
  parts.push(`标题最大长度上限：不超过 ${maxChars} 个字符`);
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
  return parts.join('\n');
}

function parseJsonResponse(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const cleaned = text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) {
      try { return JSON.parse(m[0]); } catch {}
    }
    return null;
  }
}

export async function summarizeTitleAndState(context, config) {
  const llmCfg = config?.llm || {};
  const language = llmCfg.language || 'zh-CN';
  const maxChars = llmCfg.maxTitleChars || 22;
  const existingCore = sanitizeCoreTitle(context.currentTitle || '', maxChars);
  const currentTitleClean = Boolean(
    existingCore && (language === 'en' ? existingCore.length >= 4 : !needsChineseRetitle(existingCore)),
  );
  const fallbackTitle =
    currentTitleClean
      ? existingCore
      : extractFallbackCoreTitle((context.userMessages || []).find(Boolean) || context.currentTitle || '', maxChars);
  const fallbackState = heuristicInferFinalState(context.assistantMessage, context.eventHint);

  if (!llmCfg.enabled) {
    return { title: fallbackTitle, keepTitle: currentTitleClean, state: fallbackState, source: 'fallback-disabled' };
  }

  const baseUrl = String(llmCfg.baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
  const model = normalizeModelId(llmCfg.model, llmCfg.modelAliases);
  const timeoutMs = Math.max(3000, Math.min(60000, Number(llmCfg.timeoutMs) || 15000));

  const userPrompt = buildUserPrompt({
    userMessages: context.userMessages,
    assistantMessage: context.assistantMessage,
    currentTitle: existingCore,
    currentTitleClean,
    forceRetitle: Boolean(context.forceRetitle),
    eventHint: context.eventHint,
    customInstruction: llmCfg.customInstruction,
    maxChars,
  });

  const headers = { 'Content-Type': 'application/json' };
  if (llmCfg.apiKey) headers.Authorization = `Bearer ${llmCfg.apiKey}`;

  const body = {
    model,
    messages: [
      { role: 'system', content: buildSystemPrompt(language) },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.15,
    max_tokens: 140,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      return {
        title: fallbackTitle,
        keepTitle: currentTitleClean,
        state: fallbackState,
        source: 'fallback-http',
        error: `HTTP ${resp.status}: ${errText.slice(0, 180)}`,
        latencyMs: Date.now() - startedAt,
      };
    }
    const data = await resp.json();
    const content = data?.choices?.[0]?.message?.content || '';
    const parsed = parseJsonResponse(content);
    const keepTitle = !context.forceRetitle && Boolean(parsed?.keepTitle) && currentTitleClean;
    const candidateTitle = sanitizeCoreTitle(parsed?.title || '', maxChars);
    const title = keepTitle ? existingCore : candidateTitle || fallbackTitle;
    const rawState = String(parsed?.state || '').toLowerCase().trim();
    const hasAssistantReply = Boolean(String(context.assistantMessage || '').trim());
    let validState = ['done', 'waiting', 'error'].includes(rawState) ? rawState : fallbackState;
    if (!hasAssistantReply && validState === 'waiting' && context.eventHint !== 'wait') {
      validState = 'done';
    }
    if (fallbackState === 'error' && /^(?:interrupted by user|request cancelled|user canceled|aborted by user)/i.test(String(context.assistantMessage || '').trim())) {
      validState = 'error';
    }
    return {
      title,
      keepTitle,
      state: validState,
      source: 'llm',
      model,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      title: fallbackTitle,
      keepTitle: currentTitleClean,
      state: fallbackState,
      source: 'fallback-error',
      error: String(err?.message || err),
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function testLlmConnection(config) {
  const res = await summarizeTitleAndState(
    {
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
  return {
    ok: res.source === 'llm',
    model: normalizeModelId(config?.llm?.model, config?.llm?.modelAliases),
    baseUrl: config?.llm?.baseUrl || 'http://127.0.0.1:11434/v1',
    sampleTitle: res.title,
    keepTitle: res.keepTitle,
    sampleState: res.state,
    latencyMs: res.latencyMs || 0,
    error: res.error || null,
  };
}
