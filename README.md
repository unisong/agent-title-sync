<div align="center">

# Agent Title Sync

**一个零依赖、跨平台的多 AI Agent 会话母语标题与实时任务状态统一引擎（Hooks + MCP + Web 管理台）**

[![Node.js >= 22.5](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-0ea5e9)](#核心特性)
[![Agents 8+ Built-in](https://img.shields.io/badge/Agents-8%2B%20Built--in%20%7C%2015%2B%20Compatible-8b5cf6)](#支持的主流-agent-矩阵)
[![MCP Ready](https://img.shields.io/badge/MCP-8%20Tools-10b981)](#mcp-工具与-magpie-统一接入)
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

**Agent Title Sync** 用生命周期 Hooks 或原生插件更新状态前缀（`⏳ / ⏸️ / ✅ / ❌`），后台根据整场对话调用 OpenAI 兼容模型生成标题。通过同一个本地程序提供 **MCP Server（8 工具）** 与 **按需打开的 Web 管理台**。侧栏刷新时机取决于客户端。

---

## 架构与工作原理

<p align="center">
  <img src="./assets/architecture.svg" width="100%" alt="Agent Title Sync Architecture" />
</p>

### 核心特性

- **实时状态机一眼辨进展**：自动维护 `⏳` 进行中、`⏸️` 待你确认/等回复、`✅` 已完成、`❌` 异常/中断（也支持一键切换为 `[进行中] / [待确认] / [已完成] / [异常]` 中文括号风格）。
- **「全局主线标题」与「最新轮次状态」彻底解耦**：
  - 构造完整对话弧线（**第 1 轮开篇核心诉求 + 中间关键轮次抽样 + 最新用户输入**）提炼全局主线；
  - 引入 **`keepTitle` 防跑偏机制**：顺口追问/支线插曲只更新最新状态图标，绝不篡改整场对话的主线标题；若旧标题本身偏题或为英文则自动纠偏。
- **手动改名保护**。工具会在写入前重新读取标题。检测到外部改名或无法确定已有名称的来源时，保留正文，只更新状态前缀。英文、短名、标点、符号和长标题都受保护。客户端没有提供改名来源时，也可能保护它自动生成的名称。
- **零第三方依赖、跨平台运行**：纯 Node.js（`>= 22.5`）标准库构建（内置 `node:sqlite` + 原生 `zlib.zstd` + `fetch` + `http`），支持 **Windows / macOS / Linux**，无需编译 C++ 扩展。
- **外科手术式挂载，绝不破坏已有配置**：只增删带 `agent-title-sync` 标记的独立条目，**完整保留 Pebrel、Orca、RTK、`mcpServers` 等任何已有钩子与配置**，改前自动备份，随时一键无残留卸载。
- **历史会话并发清洗 + 快照一键回滚**：支持预览（`dry-run`）并并发清洗几百条历史英文/偏题会话，自动跳过空草稿和内部 subagent，写回前自动生成完整快照，一条命令即可还原。
- **多语言标题可切换**：支持 `zh-CN`（默认简体中文）、`ja`（日本語）、`ko`（한국어）、`en`（English）。

---

## 支持的主流 Agent 矩阵

只要客户端支持 **Lifecycle Command Hooks（命令行钩子）**、**原生插件事件（Plugin Events）** 或 **MCP stdio** 任意一种挂载方式，都可以接入本工具：

### A. 内置开箱即用适配器（8 大主流本地 Agent，含自动挂载与原生回写）

| Agent 客户端 | 挂载方式 | 监听事件 | 标题原生回写通道 | 界面刷新特性 |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code**（CLI / Desktop / VS Code） | `~/.claude/settings.json` Hooks | `UserPromptSubmit` / `PermissionRequest` / `Stop` / `StopFailure` | 开始时返回官方 `hookSpecificOutput.sessionTitle`；结束/等待追加 `.jsonl` `custom-title` | CLI & `--resume` 即时生效；桌面端切会话或刷新同步 |
| **OpenAI Codex**（CLI / Desktop / IDE） | `~/.codex/hooks.json` Hooks | `UserPromptSubmit` / `PermissionRequest` / `Stop` / `Interrupt` | 双写 `session_index.jsonl` (`thread_name`) 与 `state_5.sqlite` (`threads.name`) | Desktop 可能缓存旧名，可选用当前会话的桌面工具同步 |
| **Google Antigravity**（Desktop / IDE / `agy`） | `~/.gemini/config/hooks.json` 独立块 | `PreInvocation` (`invocationNum==0`) / `Stop` | 官方本地 HTTP RPC `ConversationService/UpdateConversation` | **秒级实时热更新**，体验最佳 |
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

> 配置文件统一保存在 `~/.agent-title-sync/config.json`，所有 Agent 钩子共享同一份配置，修改后**无需重启客户端立即生效**。

### 2. 验证连通性与钩子状态

```bash
node --no-warnings ./bin/agent-title-sync.mjs status --test-llm
```

- **Codex**：首次安装或命令变更后，在 Codex CLI 的 `/hooks` 中审核并信任包含 `agent-title-sync` 的 4 个钩子。旧版 Windows 用户先运行 `node --no-warnings ./bin/agent-title-sync.mjs hooks install codex` 修复 PowerShell 命令。用 `hooks status codex` 复查：`untrusted` 表示仍待审核，`unverified` 表示未能调用本机 Codex 的 `hooks/list`，需手动检查。工具不会代替用户授权。
- **Antigravity**：重启后若原地址失效，工具会从 `~/.gemini/antigravity/daemon/hub_*.json` 查找正在运行的本地实例，验证成功后更新缓存。客户端关闭时只能显示缓存标题，重新启动后刷新即可。

### Codex Desktop 侧栏

Codex 钩子先写状态再返回，首轮会短暂复查原生自动命名是否把标题改回首句。若新名称与首句、工具上次写入的正文都不同，按外部改名保护。首轮把名称手动改成与首句完全相同，工具可能无法区分，建议在面板中锁定。

桌面应用不会为每次文件更新发送刷新通知。可以在管理台的「规则与模型」中开启「桌面侧栏同步」，对应 `agents.codex.desktopSync`，默认关闭。开启后，`UserPromptSubmit` 会通过 `additionalContext` 提示当前桌面会话在开始与最终答复前各查询一次 `agent-titles.title_list`，核对本轮标识和当前标题后用 `codex_app.set_thread_title` 同步。每轮最多额外调用四次工具。提示中不包含标题或对话内容。需要当前会话已加载新版 MCP 和桌面工具。工具不可用、助手未执行提示或读取时发现改名冲突，侧栏可能延迟到下次刷新。可用 `agent-title-sync list --agent codex` 核对存储结果。

### 3. 一键预览并清洗历史旧标题（可选）

锁定后，AI 重算、批量清洗和快照还原都跳过受保护名称。要恢复自动改名，先在管理台解锁，或运行 `agent-title-sync lock codex <会话ID> false`。批量清洗不支持用 `--include-locked` 绕过保护。

```bash
# 1) 先预览（默认 dry-run，不会修改任何文件）
node --no-warnings ./bin/agent-title-sync.mjs backfill --limit 15

# 2) 确认无误后执行全量清洗（写回前会自动在 ~/.agent-title-sync/backups/ 生成完整回滚快照）
node --no-warnings ./bin/agent-title-sync.mjs backfill --all --apply

# 3) 从快照还原可写标题，跳过受保护的名称
node --no-warnings ./bin/agent-title-sync.mjs restore ~/.agent-title-sync/backups/titles-snapshot-<时间戳>.json
```

---

## 三种日常管理方式

### 方式一：按需打开本地 Web 管理面板（推荐）

不常驻后台、不占内存、空闲 45 分钟自动退出（也可在页面右上角随时点「退出面板」）：

```bash
node --no-warnings ./bin/agent-title-sync.mjs ui
```
- **Windows 用户**：可直接双击仓库根目录的 `launch-ui.vbs`，**无黑框静默拉起浏览器**打开管理控制台。
- 面板内置 4 个视图：**会话总览**（跨全电脑 Agent 按 `⏳/⏸️/✅/❌` 筛选、改名、锁定、AI 重算）、**钩子与连通性**（8 大 Agent 红绿灯状态 + 一键挂载/卸载 + 模型测试）、**规则与模型**（切换语言/前缀/模型即时生效）、**旧标题清洗 & 实时事件日志**。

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

接入后，你可以在任意对话中直接动口操控 8 个 MCP 工具：

| MCP 工具名 | 功能说明 |
| :--- | :--- |
| `title_status` | 查看全局配置、8 大 Agent 钩子健康度、摘要模型连通性与最近日志 |
| `title_list` | 跨 Agent 查询最近会话标题，支持按 Agent / 状态（`running/waiting/done/error`）/ 关键词筛选 |
| `title_rename` | 手动改名、手动切换状态图标或触发 AI 基于全对话脉络重算 |
| `title_lock` | 锁定或解锁核心标题文字（锁定后只自动切状态 Emoji，永不覆盖文字） |
| `title_config` | 动态修改总开关、分 Agent 开关、前缀风格（Emoji / 括号）、目标语言、摘要模型与额外提示词 |
| `title_hooks` | 查看、安全安装/修复或彻底卸载单个/全部 Agent 的 Hooks |
| `title_backfill` | 批量清洗历史会话标题（默认 `dryRun=true` 预览，确认后写回） |
| `title_open_ui` | 一句话唤起本地 Web 管理面板 |

### 方式三：完整 CLI 命令参考

```bash
agent-title-sync init [--base-url URL] [--model ID] [--lang zh-CN|ja|ko|en] [--install-hooks]
agent-title-sync status [--test-llm]
agent-title-sync hooks <status|install|uninstall> [agent|all]
agent-title-sync list [--agent claude|codex|antigravity|opencode|cursor|gemini|dsh|workbuddy] [--status running|waiting|done|error|untagged] [--limit 20]
agent-title-sync rename <agent> <sessionId> <title> [--status done] [--lock true]
agent-title-sync lock <agent> <sessionId> <true|false>
agent-title-sync backfill [--agent all] [--limit 15] [--all] [--apply]
agent-title-sync restore <snapshot.json>
agent-title-sync config [--base-url URL] [--model ID] [--lang zh-CN] [--style emoji|bracket]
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
- **Codex Desktop / OpenCode / WorkBuddy**：直接双写底层持久化存储（`state_5.sqlite` + `session_index.jsonl` / `opencode.db` / `workbuddy.db`）；若桌面端进程对当前列表做了内存缓存，切换会话或重启客户端后即可看到最新标题。
- **Cursor**：通过 `~/.cursor/hooks.json` 实时捕获提交与停止事件，在统一 Web 看板与 MCP 中维护中文标题与状态（Cursor 私有 IndexedDB 侧边栏暂不做侵入式修改）。
- **彻底卸载**：运行 `node --no-warnings ./bin/agent-title-sync.mjs hooks uninstall all` 即可无残留清除所有本工具写入的钩子与插件链接，原配置备份位于 `~/.agent-title-sync/backups/`。

---

## 本地测试

```bash
npm test
```

使用 Node 内置 `node:test`，零依赖覆盖前缀解析、中英混排视觉宽度截断、全对话弧线抽样、多帧 Zstd 读写、SVG XML 校验以及临时目录隔离的 8 大 Agent 钩子幂等挂载/卸载测试。

## License

[MIT](./LICENSE)
