<div align="center">

# Agent Title Sync

**一个零依赖、跨平台的多 AI Agent 会话母语标题与实时任务状态统一引擎（Hooks + MCP + Web 管理台）**

[![Node.js >= 22.5](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-0ea5e9)](#核心特性)
[![Agents 8+ Built-in](https://img.shields.io/badge/Agents-8%2B%20Built--in%20%7C%2015%2B%20Compatible-8b5cf6)](#支持的主流-agent-矩阵)
[![MCP Ready](https://img.shields.io/badge/MCP-9%20Tools-10b981)](#mcp-工具与-magpie-统一接入)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b.svg)](./LICENSE)

**简体中文** | [English](./README.en.md)

<br/>

<img src="./assets/hero-demo.svg" width="100%" alt="Agent Title Sync Before and After Animated Demo" />

</div>

---

## 为什么需要 Agent Title Sync？（解决的 4 大高频痛点）

如果你同时在本地使用 **Claude Code、OpenAI Codex、Antigravity、OpenCode、Cursor、Gemini CLI、DeepSeek Harness、WorkBuddy** 等多个 AI Coding Agent，大概率每天都在被下面 4 个问题折磨：

1. **自动标题满屏英文，非英语母语一眼扫不清**
   - 即使你全程用中文提问，客户端后台的隐藏标题生成器仍频繁生成 `Optimizing AI Agent Conversation Titles`、`Local LLM Deployment Guide` 这类全英文标题。
   - **纯靠提示词（`CLAUDE.md` / `AGENTS.md` / `GEMINI.md`）治不了本**：因为后台标题器根本不读取你的主对话规则。
2. **首句偏题 & 末轮顺口追问把整场主线带偏**
   - 首句发了 `"读取当前项目"`、`"看下这个报错"` 或粘贴大段路径/日志，标题就永远定格成 `# Files mentioned by the user...`；
   - 或者整场都在重构某个核心模块，第 5 轮顺口问了句 `"本机 Node 要升级吗？"`，普通重命名脚本直接把整场标题覆盖成 `"评估 Node 升级"`。
3. **并发开十几个会话，根本看不清哪个跑完了、哪个卡在等你确认**
   - 原生侧边栏不会把任务状态写进标题。你不得不挨个点开十几个历史会话确认：它还在跑？在等你点权限审批？在向你提问？还是已经完成了或报错中断了？
4. **纯 MCP 无法全自动，重型看板壳又不回写原生侧边栏**
   - MCP 是被动工具，无法在你刚按下回车、弹出审批框或 Agent 报错中断的那一刻自动触发；外部终端看板又只管自己的界面，切回原生客户端侧边栏依然一团乱。

**Agent Title Sync** 用生命周期 Hooks 或原生插件更新进度标记，后台根据对话主线调用 OpenAI 兼容模型生成标题。通过同一个本地程序提供 **MCP Server（9 工具）** 与 **按需打开的 Web 管理台**。侧栏刷新时机取决于客户端。

## 1.4 的标题历史与命名偏好

### 在「会话总览」找回旧标题、区分同名会话

- 点击会话右侧的「历史」，对照当前名称和各版本的正文、时间、来源、锁定状态。选中旧标题，点「确认恢复」。只恢复这一条会话的正文，保留当前进度。「恢复后锁定正文」默认勾选，可在确认前取消。离线或完全锁定时只能查看。
- 新版本在本机 `~/.agent-title-sync/state.sqlite` 记录正文和锁定变化。单纯切换进度不会增加版本。升级前的标题仅能从最近 500 条事件日志中找回来源可核实的部分，无法重建完整历史。要撤销整批写入，请使用「批量修复与日志」中的批次快照。
- 勾选「仅看同名」，查看同一工作目录下正文相同的会话。比较时忽略进度标记、大小写和多余空白。工具先查本会话已有的标题候选，再查仍有效的已保存预览。点击「区分同名」对照原名和建议，选择「采用建议」「保留原名」或「手动改名」。采用建议会锁定正文，进度仍可更新。没有合适的候选时保留原名。查找同名会话不调用模型，不自动改名。

### 在「规则与模型」设置简称和偏好

- 在「项目简称」点「添加简称」，填写项目名或绝对目录及其简称，再点「保存配置」。例如将 `agent-title-sync` 简写为 `标题同步`，`agent-title-sync · 修复标题覆盖` 会显示为 `标题同步 · 修复标题覆盖`。原项目名仍可搜索。
- 简称由所有客户端共用。目录规则包含子目录，多个目录匹配时优先采用最长路径。「关键词＋项目摘要」只替换左侧，其他标题按独立词匹配项目名。手动名称保持原样。更新已有自动标题时，点「预览标题重排」，核对并勾选后再写入。
- 「命名偏好 → 在本机学习手动改名」默认关闭。启用并保存后，只统计通过本工具手动改名的变化，每个会话只计最近一次。至少 3 个会话中有三分之二呈现相同倾向时，才会建议调整「表达详略」或「命名风格」。点「采用」可先检查并编辑全局默认，点「保存配置」后才生效。
- 关闭学习会保留已有统计。点「忘记此偏好」可删除某一条建议对应的统计，其他统计保留。点「清空学习数据」可删除全部本机偏好统计，保留标题历史、设置和学习开关。

## 1.3 的任务进度与待处理视图

在「会话总览」点「需要我处理」，或直接选「待授权」「待选择」「待验收」「执行失败」「疑似停滞」。再次点击取消筛选。数量按客户端、搜索词和子任务范围跨页统计。每条会话显示处理原因，有执行记录时还可查看最近活动和步骤。总览可见且空闲时约每 20 秒自动刷新。

在「规则与模型 → 标题与进度」选择「进度详略」。阶段来自实际执行记录，如 `🧪 测试中`。详细模式仅在计划明确时附加已完成步数和总数，如 `🧪 测试中 2/5`。没有对应记录时退回阶段或基础状态。

- Codex 和 Claude Code 需要运行新版 Web 管理台或 MCP 服务，约每 20 秒检查一次侧栏进度。Codex 还需启用「自动补齐已记录的遗漏状态」。
- DeepSeek Harness 由原生插件根据事件更新。其他客户端继续使用基础状态。升级后请重新启动管理台、重新连接 MCP 并重新加载常驻插件。
- 「疑似停滞」只提醒你核查任务，既不会终止进程，也不会改名。必须有本轮执行记录且超过设定时间没有活动。缺少证据、工具仍在执行或明确等待回复时，不报停滞。

## 升级到 1.2.1

1.2.1 将表达详略和标题总字数上限分开设置。Web 面板顶部显示版本号和源码指纹。打开、刷新或返回页面时，面板会核对当前页面、运行中的服务和本机文件。「本地已是最新」表示三者一致，检查不会访问 GitHub。看到「页面可刷新」时用浏览器重新加载，看到「需重启面板」时退出面板再打开。

升级前建议先退出旧管理台，暂停旧版 `agent-titles` MCP，备份 `~/.agent-title-sync/` 下的 `config.json` 和现有状态文件。新版首次访问状态时将旧 `state.json` 导入 `state.sqlite`，保留原文件，此后只更新数据库。更新代码后重新启动管理台、重新连接 MCP，使用常驻插件的客户端也需重新加载插件。已运行的旧进程不会自动加载新代码。

---

## 架构与工作原理

<p align="center">
  <img src="./assets/architecture.svg" width="100%" alt="Agent Title Sync Architecture" />
</p>

### 核心特性

- **进度可放在标题前或后**。默认用 `⏳` 进行中、`⏸️` 等回复、`🔐` 待授权、`📋` 待验收、`✅` 已完成、`❌` 异常、`⏹️` 已中断、`⚪` 未知。实际可识别的状态取决于客户端事件和回复内容。
- **标题和进度分别更新**。摘要模型参考开篇诉求、中间轮次抽样和最新输入。对临时追问，模型可返回 `keepTitle` 保留原主线。默认在第 1、3 轮尝试生成标题，开场寒暄会推迟到首个实际任务。
- **手动改名保护**。默认开启严格保护。工具写入前会核对现名和上次写入记录，保留外部改名或来源不明的正文。客户端没有提供来源时，也可能保护其自动生成的名称。
- **零第三方依赖、跨平台运行**：纯 Node.js（`>= 22.5`）标准库构建（内置 `node:sqlite` + 原生 `zlib.zstd` + `fetch` + `http`），支持 **Windows / macOS / Linux**，无需编译 C++ 扩展。
- **按标记安装钩子**。安装器管理 `agent-title-sync` 条目，保留其他钩子，已有配置的备份位于 `~/.agent-title-sync/backups/`。
- **历史会话批量修复**。预览后选择要写入的会话，写入前保存标题快照，撤销时跳过后来有改动的会话。
- **多语言标题可切换**：支持 `zh-CN`（默认简体中文）、`ja`（日本語）、`ko`（한국어）、`en`（English）。

---

## 支持的主流 Agent 矩阵

只要客户端支持 **Lifecycle Command Hooks（命令行钩子）**、**原生插件事件（Plugin Events）** 或 **MCP stdio** 任意一种挂载方式，都可以接入本工具：

### A. 内置开箱即用适配器（8 大主流本地 Agent，含自动挂载与原生回写）

| Agent 客户端 | 挂载方式 | 监听事件 | 标题原生回写通道 | 界面刷新特性 |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code**（CLI / Desktop / VS Code） | `~/.claude/settings.json` Hooks | `UserPromptSubmit` / `PermissionRequest` / `Stop` / `StopFailure` | 开始时返回官方 `hookSpecificOutput.sessionTitle`；结束/等待追加 `.jsonl` `custom-title` | CLI & `--resume` 即时生效；桌面端切会话或刷新同步 |
| **OpenAI Codex**（CLI / Desktop / IDE） | `~/.codex/hooks.json` Hooks | `UserPromptSubmit` / `PermissionRequest` / `Stop` / `Interrupt` | 双写 `session_index.jsonl` (`thread_name`) 与 `state_5.sqlite` (`threads.name`) | Desktop 可能缓存旧名，可选用当前会话的桌面工具同步 |
| **Google Antigravity**（Desktop / IDE / `agy`） | `~/.gemini/config/hooks.json` 独立块 | `PreInvocation` (`invocationNum==0`) / `Stop` | 官方本地 HTTP RPC `ConversationService/UpdateConversation` | 在线时可直接更新，离线显示缓存 |
| **OpenCode**（TUI / Desktop） | `~/.config/opencode/plugins/agent-title-sync.mjs` 原生插件 | `session.status` / `session.idle` / `session.error` / `permission.asked` | 更新 `~/.local/share/opencode/opencode.db` `session.title` | 切会话或刷新列表即同步 |
| **Cursor**（Cursor Agent IDE） | `~/.cursor/hooks.json` Hooks | `beforeSubmitPrompt` / `stop` | 写入本地 sidecar 索引并同步至统一 Web 看板 & MCP（不阻塞提示词） | 在统一看板与 MCP 实时追踪状态与中文摘要 |
| **Gemini CLI**（`@google/gemini-cli`） | `~/.gemini/settings.json` Hooks | `BeforeAgent` / `AfterAgent` | 更新 `~/.gemini/tmp/*/chats/session-*.json` `title` / `summary` | 符合严格纯 JSON stdout 契约，零干扰 |
| **DeepSeek Harness (DSH)**（Desktop / Web / Headless） | 原生 Cordis 插件 (`cordis.patch.yml`) | `session/event` (`user/message`, `turn/end`) | 活跃会话调用 `ctx.sessionTitle.rename()`；历史冷会话追加多帧 Zstd `session/title` | **进程内实时热更新**，自动 `source: user` 防覆盖 |
| **WorkBuddy / CodeBuddy**（含 WorkBuddy AI） | `~/.workbuddy` / `~/.workbuddy-ai` / `~/.codebuddy` `settings.json` Hooks | `UserPromptSubmit` / `PermissionRequest` / `Stop` | 更新 `workbuddy.db` / `codebuddy.db` `sessions(title, custom_title)` | 自动过滤 `<system-reminder>`，切列表刷新 |

### B. 通用兼容与可扩展生态（MCP / 自定义 Hook / 30 行适配器扩展）

以下同样支持 **MCP stdio**、**自定义外部命令钩子** 或 **本地 JSON/SQLite 会话存储** 的主流 Agent，可直接接入本工具的 `agent-titles` MCP Server，或按 [扩展新 Agent 适配器](#扩展新的-agent-适配器) 约 30 行代码即可接入自动改名：

- **Windsurf (Cascade)** — 支持 MCP stdio 接入统一看板、手动改名与跨 Agent 任务查询
- **Cline / Roo Code / Kilo Code** — 支持 MCP stdio 接入；任务历史存储在 `taskHistory.json`，极易编写适配器
- **Zed Agent / Goose / Pi / Pi-Desktop / Crush / Aider** — 均支持通过 MCP stdio 或生命周期回调脚本接入统一状态管理
- **Magpie Library（推荐搭配）** — 一条命令将 `agent-titles` MCP 统一分发到你电脑上的全部 Agent

---

## 快速开始

### 前置要求
- **Node.js `>= 22.5.0`**（推荐 Node 22 LTS / Node 24 LTS，使用内置 `node:sqlite` 与原生 Zstd，**零 `npm install`**）
- 任意一个 **OpenAI 兼容接口的快速轻量模型**（本地零成本推荐 Ollama `qwen2.5:3b`、LM Studio 或本地网关如 Magpie；云端推荐 DeepSeek、Gemini Flash、Claude Haiku、GPT-4o-mini 等）

### 1. 克隆项目并初始化

```bash
git clone https://github.com/unisong/agent-title-sync.git
cd agent-title-sync

# 自动探测本机已安装的 Agent 与本地模型网关（Ollama / LM Studio / Magpie），并输出 MCP 配置片段
node --no-warnings ./bin/agent-title-sync.mjs init
```

也可以在 `init` 时直接指定你的摘要模型、目标语言并一键挂载所有已检测到的 Agent 钩子：

```bash
# 示例 A：使用本地 Ollama（零费用、完全离线）
node --no-warnings ./bin/agent-title-sync.mjs init \
  --base-url http://127.0.0.1:11434/v1 \
  --model qwen2.5:3b \
  --lang zh-CN \
  --install-hooks

# 示例 B：使用任意云端 OpenAI 兼容 API（如 DeepSeek / OpenRouter / SiliconFlow）
node --no-warnings ./bin/agent-title-sync.mjs init \
  --base-url https://api.deepseek.com/v1 \
  --model deepseek-chat \
  --api-key sk-your-key \
  --lang zh-CN \
  --install-hooks
```

> 配置保存在 `~/.agent-title-sync/config.json`。后续钩子读取已保存规则。下文的 `agent-title-sync` 是 `node --no-warnings ./bin/agent-title-sync.mjs` 的简写。

### 2. 验证连通性与钩子状态

```bash
node --no-warnings ./bin/agent-title-sync.mjs status --test-llm
```

- **Codex**：首次安装或命令变更后，在 Codex CLI 的 `/hooks` 中审核并信任包含 `agent-title-sync` 的 4 个钩子。旧版 Windows 用户先运行 `node --no-warnings ./bin/agent-title-sync.mjs hooks install codex` 修复 PowerShell 命令。用 `hooks status codex` 复查：`untrusted` 表示仍待审核，`unverified` 表示未能调用本机 Codex 的 `hooks/list`，需手动检查。工具不会代替用户授权。
- **Antigravity**：重启后若原地址失效，工具会从 `~/.gemini/antigravity/daemon/hub_*.json` 查找正在运行的本地实例，验证成功后更新缓存。客户端关闭时只能显示缓存标题，重新启动后刷新即可。

### Codex 标题或进度没变化时

1. 打开「钩子与连通性 → Codex 同步诊断」，或查看 `status --test-llm` 返回的 `syncHealth.codex`。对比最近钩子时间和写入时间，查看模型耗时、最近错误和待补数量。钩子已安装不代表本轮实际触发。用 `list --agent codex --query <会话ID>` 核对持久化结果和锁定原因。
2. 开启 `agents.codex.reconcile`（默认开启）后，运行中的新版 MCP 服务或 Web 管理台会约每 20 秒核对最近 24 小时内最多 80 条 Codex 会话。根据本轮明确的开始、等待、已回答、完成或中断记录校正进度。仅处理已有工具写入记录且现名未变的会话，保留手动名称正文，不生成缺失标题。跳过完全锁定、仅手动或关闭进度的会话。点「检查 Codex 遗漏」可手动预览。
3. 若存储已更新而侧栏未变，可尝试切换会话或刷新客户端。`desktop: "unverified"` 表示无法确认界面是否刷新。首轮钩子会短暂复查客户端是否把标题改回首句。手动名称恰好与首句一样时难以区分，建议显式锁定。

可在「规则与模型」选择 Codex，开启「同步到 Codex 桌面侧栏」（`agents.codex.desktopSync`，默认关闭）。`UserPromptSubmit` 会通过 `additionalContext` 提示当前桌面会话在开始与最终答复前分别查询 `agent-titles.title_list`，核对本轮标识和当前标题后用 `codex_app.set_thread_title` 同步。每轮最多额外调用四次工具。提示中不包含标题或对话内容。需要当前会话已加载新版 MCP 和桌面工具。助手未执行提示、工具不可用或改名冲突时，侧栏仍可能延迟刷新。

### 3. 设置标题、进度和保护方式

在「规则与模型」选择全局或某个客户端，调整后查看示例并保存。单个客户端可恢复继承全局选项。保存配置不会批量重写历史标题。

| 选项 | 可选值及效果 |
| :--- | :--- |
| 表达详略 `titleLength` | 简洁 `short`、标准 `standard`（默认）、详细 `detailed` 决定优先保留多少信息，各档没有单独的硬性字数限制。 |
| 标题总字数上限 `llm.maxTitleChars` | 在「规则与模型」→「标题与进度」设置，所有客户端和三档共用。默认 60 字，可设 8–80 字。自动标题按可见字符（字素）计数，包含进度标记、分隔符和空格。手动名称保留原文。 |
| 命名风格 `titleStyle` | 主题 `topic`、动作 `action`、提问 `question`、结果 `result`、自然表达 `natural`、关键词＋项目摘要 `keywords`、项目名 `project`。 |
| 进度样式 `prefixStyle`、进度位置 `prefixPosition` | 表情符号 `emoji`、简洁符号 `plain`、中文标签 `bracket`、专注模式 `focus`（完成后隐藏状态标记）、隐藏进度 `off` 或自定义 `custom`（单项留空可隐藏）。位置为标题前 `prefix` 或标题后 `suffix`。 |
| 进度详略 `progressMode` | 基础 `basic`（默认）、阶段 `stage` 或详细 `detailed`。可按客户端覆盖。隐藏进度或将进行中标记留空时，侧栏不显示阶段和步数。 |
| 疑似停滞提醒 `stallMinutes` | 全局设置，默认 30 分钟。可设为 5–1440 的整数，填 `0` 关闭提醒。 |
| 名称保护 `protectionMode` | 严格保护 `strict`（默认）优先保留已有改名。智能识别 `smart` 更信任客户端标明的自动名称。只更新进度 `status-only` 保留正文，仅手动修改 `manual` 停止自动修改。 |
| 项目简称 `projectAliases` | 全局共用，最多 100 条。简称限 1–32 字，不能包含中点、换行、斜杠或反斜杠。 |
| 在本机学习手动改名 `learnPreferences` | 默认关闭。开启后收集表达详略和写法统计，建议须确认并保存。 |

读取 v1 配置时，旧版内置的 22 和 28 会按 60 处理，其他有效的自定义值保留。可用 `agent-title-sync config --max-title-chars 60` 设置全局上限。DeepSeek Harness 还受客户端的 UTF-8 字节上限约束，默认 80 字节。例如 `⏸️` 算 1 个字素，占 6 字节。

「关键词＋项目摘要」左侧只放一个可辨识的项目名、产品名或主题，右侧简述具体动作，如 `Magpie · 配置 gemini-4-neon1`。工具在本地拼接简短、标准和详细三档标题。模型返回的内容不符合格式时，不写入新标题。

在「会话总览」可单独设为「锁定正文」（仍更新进度）或「完全锁定」（连进度也保持不变）。通过工具手动改名默认锁定正文。AI 重算和批量重命名会跳过锁定的名称，需要自动改名时先解锁。

### 4. 预览、勾选与撤销

打开「规则与模型」→「更新旧版标题」，工具会自动扫描所选范围内的全部会话。扫描、查看预览和切换客户端都不会调用模型。扫描按各客户端实际生效的规则（含客户端覆盖项）核对提示词版本、语言、命名风格、模型 ID、标题总字数上限和额外要求。只改了表达详略或状态图标时，可用 `restyle` 重排缓存。

对于缺少版本记录的旧标题，工具结合旧批量报告、历史日志和候选标题核实是否由工具生成。手动名称、锁定、运行中、离线或来源不足的会话都会保留，已停用或禁止自动改名的客户端也会跳过。

「批量修复与日志」在同一张表里显示原名、候选标题和写入结果。首次可确认一键生成并写入，也可先生成预览。已有候选时，勾选后点「写入选中项」即可直接使用。只有主动生成、重新生成或重试失败项时才会调用模型，可能产生费用。

离开页面、刷新或重启管理台后，可恢复上次预览。升级或保存设置不会自动重算或写入历史候选。仍有效的候选可勾选并确认写入。名称、状态或规则变化导致候选失效时，切回「当前预览」，确认重新生成后再勾选写入。预览仅保存在本机 `~/.agent-title-sync/runtime/title-previews.json`，不含对话正文或密钥。

`restyle` 用缓存重排标题，不调用模型。`backfill` 可调用摘要模型重新生成标题，预览也可能产生费用。`reconcile` 只核对 Codex 进度。写入前会再次检查标题是否变动，结果分别列出成功、跳过和失败项。

```bash
# 只读扫描全部旧版标题，然后用当前模型预览最多 10 条
agent-title-sync backfill --outdated-only --scan-only --limit 0
agent-title-sync backfill --outdated-only --limit 10
# 默认只预览。把 id1,id2 换成确认要处理的会话 ID
agent-title-sync reconcile --limit 80
agent-title-sync reconcile --ids id1,id2 --apply
agent-title-sync restyle --agent codex --limit 15
agent-title-sync backfill --agent codex --limit 15
```

批量写入前在 `~/.agent-title-sync/backups/` 保存快照。可点「撤销这次写入」，或用 `agent-title-sync restore <snapshotPath>` 传入输出中的快照路径。撤销会跳过原名为空、完全锁定或已发生后续变更的会话。

---

## 三种日常管理方式

### 方式一：按需打开本地 Web 管理面板（推荐）

不常驻后台、不占内存、空闲 45 分钟自动退出（也可在页面右上角随时点「退出面板」）：

```bash
node --no-warnings ./bin/agent-title-sync.mjs ui
```
- **Windows 用户**：可直接双击仓库根目录的 `launch-ui.vbs`，**无黑框静默拉起浏览器**打开管理控制台。
- 面板包含「会话总览」「钩子与连通性」「规则与模型」「批量修复与日志」。会话默认分页且隐藏子任务，可勾选「显示子任务」查看。

### 方式二：MCP 工具与 Magpie 统一接入

在任意支持 MCP 的 Agent 配置中添加（或在 **Magpie** 中一键分发给所有 Agent）：

```bash
# 如果你使用 Magpie，一行命令分发给全部 Agent：
magpie library mcp add agent-titles --local -- node --no-warnings ~/.agent-title-sync/run.mjs mcp
```

或标准 `mcp.json` / `settings.json` 配置：

```json
{
  "mcpServers": {
    "agent-titles": {
      "command": "node",
      "args": ["--no-warnings", "/path/to/agent-title-sync/bin/agent-title-sync.mjs", "mcp"]
    }
  }
}
```

接入后可在对话中使用以下 9 个 MCP 工具。

| MCP 工具名 | 功能说明 |
| :--- | :--- |
| `title_status` | 查看公开配置、钩子健康度和 `syncHealth`，可选 `testLlm`、`includeLogs` |
| `title_list` | 按 `agent`、`status`、`query` 筛选，传 `duplicates=true` 仅看同名会话。`attention` 优先于 `status`，传 `attention` 看待处理项，或传 `permission`、`waiting`、`review`、`error`、`stalled` 精确筛选。支持 `limit`、`offset` 分页和 `includeInternal` 显示子任务 |
| `title_history` | 用 `agent` 和 `sessionId` 查看标题历史。WorkBuddy 可传列表返回的 `variant`。有下一页时将最后一条记录的 `id` 作为 `beforeId` 传入。恢复单条标题请在 Web 管理台确认 |
| `title_rename` | 手动改名、切换进度，或传 `regenerate: true` 让 AI 重算 |
| `title_lock` | `locked: true` 锁定正文，同时传 `fullyLocked: true` 完全锁定。`locked: false` 解锁 |
| `title_config` | 读取或更新全局 `stallMinutes`、`projectAliases` 和 `learnPreferences`。传入 `projectAliases` 会用 `project`、`alias` 对象列表替换全部简称，传 `[]` 清空。偏好学习默认关闭。指定 `agent` 可覆盖 `progressMode`、样式和保护选项，传 `inherit` 恢复继承。Codex 支持 `desktopSync`、`reconcile` |
| `title_hooks` | 查看、安全安装/修复或彻底卸载单个/全部 Agent 的 Hooks |
| `title_backfill` | `mode` 选 `backfill`（默认）、`outdated`（仅更新旧版标题）、`restyle` 或 `reconcile`。默认只预览，传 `sessionIds` 数组和 `dryRun: false` 写回指定会话 |
| `title_open_ui` | 一句话唤起本地 Web 管理面板 |

### 方式三：完整 CLI 命令参考

```bash
agent-title-sync init [--base-url URL] [--model ID] [--lang zh-CN|ja|ko|en] [--install-hooks]
agent-title-sync status [--test-llm]
agent-title-sync hooks <status|install|uninstall> [agent|all]
agent-title-sync list [--agent AGENT] [--status running|waiting|done|error|untagged] [--query TEXT] [--limit 20] [--offset 0] [--include-internal]
agent-title-sync list --attention [attention|permission|waiting|review|error|stalled]
agent-title-sync list --duplicates [--agent AGENT]
agent-title-sync history <agent> <sessionId> [--variant VARIANT] [--before-id ID]
agent-title-sync rename <agent> <sessionId> <title> [--status done] [--lock true]
agent-title-sync lock <agent> <sessionId> <true|false|full>
agent-title-sync backfill [--agent AGENT] [--limit 10] [--all] [--ids id1,id2] [--outdated-only] [--apply]
agent-title-sync backfill --outdated-only --scan-only [--agent AGENT] [--limit 10] [--ids id1,id2]
agent-title-sync restyle [--agent AGENT] [--limit 10] [--ids id1,id2] [--apply]
agent-title-sync reconcile [--limit 10] [--ids id1,id2] [--apply]
agent-title-sync restore <snapshot.json>
agent-title-sync config [--base-url URL] [--model ID] [--lang zh-CN] [--max-title-chars 60]
agent-title-sync config [--progress-mode basic|stage|detailed] [--stall-minutes 30]
agent-title-sync config [--agent AGENT] [--length short|standard|detailed] [--title-style topic|action|question|result|natural|keywords|project]
                        [--style emoji|plain|bracket|focus|off|custom] [--position prefix|suffix] [--protection strict|smart|status-only|manual]
agent-title-sync ui [--port 38425] [--no-open]
agent-title-sync logs [--limit 30]
```

---

## 扩展新的 Agent 适配器

架构高度解耦，新增任意本地 Agent 只需 3 步（约 30～60 行纯 JS 代码）：

1. 在 `src/adapters/<your-agent>.mjs` 实现 3 个标准异步函数：
   - `listSessions({ limit })` → 返回 `[{ agent, id, title, coreTitle, status, cwd, updatedAt, transcriptPath }]`
   - `readContext(sessionId, hint)` → 返回 `{ sessionId, rawTitle, userMessages, assistantMessage, cwd, transcriptPath }`
   - `writeTitle(sessionId, newTitle, hint)` → 返回 `{ ok: true | false, error? }`
2. 在 `src/adapters/index.mjs` 与 `src/config.mjs` (`SUPPORTED_AGENTS` / `AGENT_LABELS`) 中注册。
3. 在 `src/hooks-installer.mjs` 添加该 Agent 的钩子/插件读写逻辑（只操作带 `agent-title-sync` 标记的条目即可）。

欢迎提 PR 一起覆盖更多 Agent 客户端！

---

## 客户端刷新机制与已知边界

- **Antigravity & DeepSeek Harness**：走官方 RPC / 进程内 Cordis API，标题和状态均支持**实时热更新**（DSH 首次安装插件后需重启一次生效）。
- **Claude Code**：`UserPromptSubmit` 走官方 `hookSpecificOutput.sessionTitle` 即时生效；`Stop` 阶段通过追加标准 `custom-title` 写入会话 `.jsonl`，在 `--resume`、重开列表或桌面端刷新时生效。
- **Codex Desktop / OpenCode / WorkBuddy** 的持久化存储和侧栏缓存可能不同步。即使写入成功，工具也无法保证客户端何时刷新。
- **Cursor**：通过 `~/.cursor/hooks.json` 实时捕获提交与停止事件，在统一 Web 看板与 MCP 中维护中文标题与状态（Cursor 私有 IndexedDB 侧边栏暂不做侵入式修改）。
- **彻底卸载**：运行 `node --no-warnings ./bin/agent-title-sync.mjs hooks uninstall all` 即可无残留清除所有本工具写入的钩子与插件链接，原配置备份位于 `~/.agent-title-sync/backups/`。

---

## 本地测试

```bash
npm test
```

使用 Node 内置 `node:test`，零依赖覆盖前缀解析、可见字符与字节上限、全对话弧线抽样、多帧 Zstd 读写、SVG XML 校验以及临时目录隔离的 8 大 Agent 钩子幂等挂载/卸载测试。

## License

[MIT](./LICENSE)
