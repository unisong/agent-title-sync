<div align="center">

# Agent Title Sync

**用你的语言为 Codex、Claude Code、Antigravity 等客户端的会话命名，在标题里查看任务进度。**

[![Node.js >= 22.15](https://img.shields.io/badge/Node.js-%3E%3D22.15-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-0ea5e9)](#核心特性)
[![Agents 8+ Built-in](https://img.shields.io/badge/Agents-8%2B%20Built--in%20%7C%2015%2B%20Compatible-8b5cf6)](#支持的主流-agent-矩阵)
[![MCP Ready](https://img.shields.io/badge/MCP-9%20Tools-10b981)](#方式二mcp-工具与-magpie-统一接入)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b.svg)](./LICENSE)

**简体中文** | [English](./README.en.md)

**[在线交互体验](https://unisong.github.io/agent-title-sync/)** · **[下载最新正式版](https://github.com/unisong/agent-title-sync/releases/latest)** · [更新与回退](#升级与版本检查) · [命令行安装](#命令行安装)

</div>

## 下载与启动

1. 安装 [Node.js](https://nodejs.org/)（推荐 **24 LTS**，在线更新至少需要 **22.15.0**）。在[官方 Release](https://github.com/unisong/agent-title-sync/releases/latest) 的 **Assets** 下载 `agent-title-sync-vX.Y.Z.zip`，完整解压到单独的固定目录。无需 Git 或 `npm install`。GitHub 自动生成的 `Source code` 压缩包缺少在线更新所需的清单。
2. **Windows** 双击 `launch-ui.vbs`。**macOS / Linux** 或 Windows 脚本不可用时，在解压后的 `agent-title-sync` 目录运行 `node --no-warnings ./bin/agent-title-sync.mjs ui`。
3. 在「设置 → AI 摘要模型」可直接点选 **Nebius Open Models / Ollama 本地 / DeepSeek / OpenRouter** 快捷预设，或手动填写 OpenAI 兼容接口地址、可选 API 密钥与模型 ID，保存设置。管理台页眉右上角支持一键切换 **`EN / 中文`** 界面语言。在「诊断」里为要用的客户端点「挂载 / 修复」。
4. **Codex 用户**在 CLI 中输入 `/hooks`，核对并信任 Agent Title Sync 的 4 个钩子。管理台显示 **4/4** 后，新建会话发送一条具体任务。进度可以先出现，标题要等模型返回，侧栏刷新时间由客户端决定。

**已安装？** 从正式版 v1.6.1 起，在管理台页眉点「检查更新」。v1.5.4 及更早版本请先[手动升级一次](#升级与版本检查)。

日常自动命名无需一直打开管理台。默认严格保护会保留手动名称和来源不明的标题。要连进度一起保留，在会话行的「更多」里选择「完全锁定」。

<img src="./assets/console-sessions.png" width="100%" alt="会话页示例数据，按客户端查看标题、任务进度和需要处理的会话" />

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

## 推荐设置与标题管理

### 在「会话」找回旧标题、区分同名会话

- 展开会话的「更多」并选择「标题历史」，对照当前名称和各版本，再选择「确认恢复」。只恢复该会话正文，保留当前进度。离线或完全锁定时只能查看。
- 标题历史保存在本机 `~/.agent-title-sync/state.sqlite`。要撤销一批更新，请使用「会话 → 整理已有标题」中的写入记录和快照。
- 勾选「仅看同名」，查看同一工作目录下正文相同的会话。比较时忽略进度标记、大小写和多余空白。工具先查本会话已有的标题候选，再查仍有效的已保存预览。点击「区分同名」对照原名和建议，选择「采用建议」「保留原名」或「手动改名」。采用建议会锁定正文，进度仍可更新。没有合适的候选时保留原名。查找同名会话不调用模型，不自动改名。

### 在「设置」选择效果

- 选择「日常推荐」「窄侧栏」或「少打扰」。预设只调整全局标题和进度样式，保留严格保护及各客户端单独设置；选择后查看同页预览，点「保存设置」才会影响之后生成的标题。保存不会自动改写已有标题。

<img src="./assets/console-settings.png" width="100%" alt="设置页示例，选择标题与进度预设并预览侧栏效果" />

- 「调整标题与进度」可微调命名方式、详略、总字数上限、进度标记和保护方式。项目简称与手动改名学习在「更多设置」中；更改简称后仅影响之后生成的标题。
- 在「设置 → AI 摘要模型」点「读取可用模型」，管理台会列出已保存接口的 `/models` 返回的模型。将「列表选中后填入」切到「备选模型」，搜索并选择模型，或手动填写 ID。点「保存设置」启用，清空备选后保存可关闭。「测试主模型」和「测试备选模型」分别调用对应模型，可能产生费用。
- 主备模型共用接口和密钥。使用 Magpie 时，建议选择来自不同供应商的两个模型。自动命名、AI 重算和批量预览遇到请求失败、超时或标题格式无效时，工具会尝试一次备选模型。下一次生成仍从主模型开始。若两个模型都返回 401 或 403，请检查网关登录状态、密钥和模型访问权限。
- 「更多设置 → 在本机学习手动改名」默认关闭。启用并保存后，只统计通过本工具手动改名的变化。建议须由你采用并保存才生效；忘记单项或清空统计不会删除标题历史。
- 关闭学习会保留已有统计。点「忘记此偏好」可删除某一条建议对应的统计，其他统计保留。点「清空学习数据」可删除全部本机偏好统计，保留标题历史、设置和学习开关。

## 任务进度与待处理视图

在「会话」点「需要我处理」，或直接选「待授权」「待选择」「待验收」「执行失败」「疑似停滞」。再次点击取消筛选。数量按客户端、搜索词和子任务范围跨页统计。每条会话显示处理原因，有执行记录时还可查看最近活动和步骤。会话列表可见且空闲时约每 20 秒自动刷新。

在「设置 → 调整标题与进度」选择「进度详略」。阶段来自实际执行记录，如 `🧪 测试中`。详细模式仅在计划明确时附加已完成步数和总数，如 `🧪 测试中 2/5`。没有对应记录时退回阶段或基础状态。

- Codex 和 Claude Code 需要运行新版 Web 管理台或 MCP 服务，约每 20 秒检查一次侧栏进度。Codex 还需启用「后台补齐进度和遗漏的首次摘要」。
- DeepSeek Harness 由原生插件根据事件更新。其他客户端继续使用基础状态。
- 「疑似停滞」只提醒你核查任务，既不会终止进程，也不会改名。必须有本轮执行记录且超过设定时间没有活动。缺少证据、工具仍在执行或明确等待回复时，不报停滞。

## 升级与版本检查

**从 v1.5.4 或更早版本升级**时，请先在「诊断 → 高级操作」中退出旧面板。按[下载与启动](#下载与启动)将新版 ZIP 解压到新目录并启动，保留有本地改动的旧目录。Git 用户可在自己的仓库中手动更新到正式版标签。如果 MCP 或常驻插件直接引用旧路径，请更新路径后重新连接或加载。

**从 v1.6.1 起**，先保存设置并等批量任务结束。在本机管理台页眉点「检查更新」，查看摘要或打开「完整更新日志」。确认「立即更新」后，管理台会下载官方 Release ZIP、校验 SHA-256、版本和文件清单，完成切换后自动重启并核对版本。Windows 若提示安装目录被占用，请关闭仍在使用该目录的终端后重试。

- **自动检查默认关闭。** 在「设置 → 更多设置 → 版本更新」开启并保存。打开管理台或刚启用时，首次或距上次检查已满 24 小时才自动查询。发现新版只在页眉提示，安装仍需你确认。
- **ZIP 安装**只在带有 `.agent-title-release.json` 清单且文件未变动的原目录更新。目录有增删或修改时，请保留原目录，另行解压安装。
- **Git 安装**只支持跟踪官方 HTTPS 仓库 `origin/main` 的本地 `main` 分支。工作区须干净且能快进到已核实的正式版标签。存在本地改动、额外提交或分叉时，请用 Git 手动处理。
- **核对结果。** 「本机版本一致」仅表示页面、服务和本机文件一致。到「诊断 → 版本与更新」查看后台同步和 MCP 报告。后台切换约需 40 秒，仍不一致或通信层有更新时，请重新连接 `agent-titles`。常驻插件需重新加载。
- **回退。** 管理台保留上一个可用版本。新版启动异常时会尝试自动恢复，也可在「诊断 → 版本与更新」选择「回退至 v…」并确认。Git 回退只调整更新后仍未变化的本地分支，不推送远端。

更新和回退保留 `~/.agent-title-sync/` 下的设置与会话历史。建议事先备份 `config.json` 和 `state.sqlite`。数据格式不兼容时，在线安装会停止，请按发布说明手动迁移。仍使用 `state.json` 的旧版首次访问时会将其导入 SQLite，保留原文件。

---

## 架构与工作原理

<p align="center">
  <img src="./assets/architecture.svg" width="100%" alt="Agent Title Sync Architecture" />
</p>

### 核心特性

- **进度可放在标题前或后**。默认用 `⏳` 进行中、`⏸️` 等回复、`🔐` 待授权、`📋` 待验收、`✅` 已完成、`❌` 异常、`⏹️` 已中断、`⚪` 未知。实际可识别的状态取决于客户端事件和回复内容。
- **标题和进度分别更新**。摘要模型参考开篇诉求、中间轮次抽样和最新输入。对临时追问，模型可返回 `keepTitle` 保留原主线。默认在第 1、3 轮尝试生成标题，开场寒暄会推迟到首个实际任务。
- **首次摘要自动补算**。钩子在派发首次命名任务前保存待办。MCP 或 Web 管理台运行期间会定期检查，其他会话成功命名也会触发检查。每次最多补算一条最近 24 小时内、已结束且来源可核实的待办。每条最多后台生成 3 次，前两次失败后分别间隔至少 5 分钟和 1 小时。补算会调用配置的模型，可能产生费用。继续对话时仍可超出设定轮次重试。DSH 常驻插件在后续对话事件中重试。
- **手动改名保护**。默认开启严格保护。工具写入前会核对现名和上次写入记录，保留外部改名或来源不明的正文。客户端没有提供来源时，也可能保护其自动生成的名称。
- **跨平台运行**。核心只需 Node.js（`>= 22.15`），支持 **Windows / macOS / Linux**，不需要在本项目安装 npm 依赖。离线写入 DSH v4 历史标题时使用本机 DSH CLI 自带的存储接口。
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
| **DeepSeek Harness (DSH)**（Desktop / Web / Headless） | 原生 Cordis 插件 (`cordis.patch.yml`) | `session/event` (`user/message`, `turn/end`) | 实时改名用 `ctx.sessionTitle.rename()`，历史 v4 用 DSH 独占写入句柄 | 实时同步，跳过委派子任务，受占用的会话不在外部写入 |
| **WorkBuddy / CodeBuddy**（含 WorkBuddy AI） | `~/.workbuddy` / `~/.workbuddy-ai` / `~/.codebuddy` `settings.json` Hooks | `UserPromptSubmit` / `PermissionRequest` / `Stop` | 更新 `workbuddy.db` / `codebuddy.db` `sessions(title, custom_title)` | 自动过滤 `<system-reminder>`，切列表刷新 |

### B. 通用兼容与可扩展生态（MCP / 自定义 Hook / 30 行适配器扩展）

以下同样支持 **MCP stdio**、**自定义外部命令钩子** 或 **本地 JSON/SQLite 会话存储** 的主流 Agent，可直接接入本工具的 `agent-titles` MCP Server，或按 [扩展新 Agent 适配器](#扩展新的-agent-适配器) 约 30 行代码即可接入自动改名：

- **Windsurf (Cascade)** — 支持 MCP stdio 接入统一看板、手动改名与跨 Agent 任务查询
- **Cline / Roo Code / Kilo Code** — 支持 MCP stdio 接入；任务历史存储在 `taskHistory.json`，极易编写适配器
- **Zed Agent / Goose / Pi / Pi-Desktop / Crush / Aider** — 均支持通过 MCP stdio 或生命周期回调脚本接入统一状态管理
- **Magpie Library（推荐搭配）** — 一条命令将 `agent-titles` MCP 统一分发到你电脑上的全部 Agent

---

## 命令行安装

### 前置要求
- `package.json` 声明 **Node.js `>= 22.5.0`**。推荐 **24 LTS**。使用 22 系列时请选 **22.15.0 或更新版本**，以便直接使用内置 SQLite 和 Zstd。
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
# 示例 C：使用一键预设接入 Nebius Token Factory 开源模型（支持 nebius / ollama / deepseek / openrouter）
export NEBIUS_API_KEY="your-key"
node --no-warnings ./bin/agent-title-sync.mjs init --preset nebius --lang zh-CN --install-hooks
```

> 配置保存在 `~/.agent-title-sync/config.json`。后续钩子读取已保存规则。下文的 `agent-title-sync` 是 `node --no-warnings ./bin/agent-title-sync.mjs` 的简写。

### 2. 验证连通性与钩子状态

```bash
node --no-warnings ./bin/agent-title-sync.mjs status --test-llm
```

- **Codex** 首次安装或命令变更后，在管理台首页挂载钩子。Windows 用户点「打开 Codex CLI」。看到 `Hooks need review` 时，若已确认全部待审项都来自 Agent Title Sync，选第 2 项 **Trust all and continue**，按回车。返回管理台看到 **4/4**，就可以关闭 CLI，在 Codex 桌面端新建会话，发送一条具体任务。

  需要逐项核对时，选第 1 项 **Review hooks**，或在 CLI 输入 `/hooks`。每行代表一种触发时机，`Installed` 是已安装数，`Active` 是已启用数，`Review` 是待审核数。用方向键选中待审核的行，按回车查看命令，核对后按提示信任。插件使用 `UserPromptSubmit`（发送消息）、`PermissionRequest`（请求权限）、`Stop`（本轮结束）和 `Interrupt`（中断）。
- **Antigravity**：客户端不标明谁改了标题。工具在会话创建后 30 秒内的首次 `PreInvocation` 核对首条用户消息、钩子输入（若有）和首次观察的标题。缺少 `prompt` 时，可用对话记录中第 0 步的明确用户输入和创建时间验证，标题与提问语言不同也可生成。首轮允许一次从摘要到原生标题的过渡；已观察到的标题再变动时保留新名称。重复启动或快速结束不会重置首次观察。记录晚到时，后续触发会复核原输入和现名。对旧版误锁，仅在创建后 5 秒内的初始写入、首条输入时间和未改名历史均可核实时恢复。其他来源不明的名称仍受保护。若管理台 RPC 地址失效，工具会从 `~/.gemini/antigravity/daemon/hub_*.json` 查找正在运行的实例并验证后更新缓存；客户端关闭时仅显示缓存标题。
- **标题来源未知的客户端**：Gemini CLI、Cursor 和 OpenCode 未提供可区分自动标题与手动命名的可靠来源记录。严格保护会保留来源未知的现名，避免覆盖手动名称；确认是自动标题后，可在会话页解锁并用「AI 重算」更新。

### Codex 标题或进度没变化时

Codex 会核对同一轮的结束事件和桌面标题写入回执。默认用 `❌` 标记明确的执行失败或最终回复中仍未解决的阻塞，用 `⏹️` 标记用户中断。正常结束时保留已确认的 `📋` 待验收或 `⏸️` 等回复。过程消息、历史报错、重试成功和条件提示不会单独触发失败标记。摘要模型只负责生成标题正文，无法单独将本轮改判为失败。

**4/4** 表示四个钩子都已受信任并启用。打开「诊断」可查看最近一次触发、写入和 AI 摘要状态。若已授权但一直没有触发记录，完全退出并重新打开 Codex，再发送一条消息。若摘要失败，可在「设置 → AI 摘要模型」分别测试主模型和备选模型。

从 v1.5.4 起，验证成功后首页会收起安装引导。若只有某条会话没有改名，查看该行的「标题受保护」原因或摘要错误，无需重新挂载钩子。

授权后已有会话会在后续消息触发时按规则处理。插件会核对被截断的首句预览、首次写入时间、后续改名和手动命名标记。要单独重算受保护的旧标题，在「会话」找到它，点「更多」，将名称保护改为「未锁定」，再点「AI 重算」预览并采用。

Windows 桌面版自带的 CLI 若在欢迎页闪退并提示 `no complete local package`，请从管理台重新打开。管理台会检测 CLI 支持的参数，在支持时使用 `--no-daemon`。也可展开「在 PowerShell 中手动启动」复制完整命令。旧钩子若显示 `Unnamed hook`，检查命令是否指向 `.agent-title-sync/run.mjs`。在「诊断」中选择 Codex 的「挂载 / 修复」可更新旧版命令。

命令行可运行 `node --no-warnings ./bin/agent-title-sync.mjs hooks status codex` 复查。`untrusted` 表示待审核，`disabled` 表示有钩子被禁用，`unverified` 表示本机 Codex 暂时无法返回 `hooks/list`。安装结果的 `ok` 表示配置写入成功，`ready` 表示 4 项均已受信任并启用。自定义配置目录时，请让管理台和 Codex 使用相同的 `CODEX_HOME`。

Codex 的钩子会在发送消息和结束对话轮次时按需启动。关闭 Web 管理台后，自动命名仍可运行。使用本地模型网关时，请保持网关可用。仅配置主模型时，首轮摘要遇到网络中断、超时或 HTTP 408、429、5xx，后台任务会核对当前会话、标题和设置，再重试一次。重试的超时上限为原设置的两倍，最长 60 秒。

Windows 版 Codex Desktop 有时会在首轮写入自己的标题。工具还原网址转义、链接文字和连续空白，再按桌面端 60 字预览规则精确核对首问、首次写入时间及后续变动。原生摘要另查桌面端生成和写入日志。「标题来源未知」表示工具暂时无法核实自动命名，期间保留正文。明确锁定、手动命名标记和无法解释的改名优先受保护。详见[自动标题可靠性审查与重构方案](./TITLE_RELIABILITY.md)。

1. 打开「诊断 → Codex 同步诊断」，或查看 `status --test-llm` 返回的 `syncHealth.codex`。对比最近钩子时间和写入时间，查看模型耗时、最近错误和待补数量。钩子已安装不代表本轮实际触发。用 `list --agent codex --query <会话ID>` 核对持久化结果和锁定原因。
2. 开启 `agents.codex.reconcile`（默认开启）后，MCP 服务或 Web 管理台约每 20 秒核对最近 24 小时内最多 80 条 Codex 会话的进度。后台另查首次命名待办和旧版误判的近期首问预览，核实本轮完成记录与现名后才补算。来源最多复核 6 次，核实前不调用模型。未收到钩子且无工具记录的会话不会自动重算。「显示进度」仅控制状态显示。「诊断 → 检查遗漏状态」可手动预览进度变更。
3. 若存储已更新而侧栏未变，可尝试切换会话或刷新客户端。`desktop: "unverified"` 表示无法确认界面是否刷新。首轮钩子会短暂复查客户端是否把标题改回首句。手动名称恰好与首句一样时难以区分，建议显式锁定。

可在「设置 → 更多设置 → 客户端差异」选择 Codex，开启「提示助手同步 Codex 桌面侧栏」（`agents.codex.desktopSync`，默认关闭）。`UserPromptSubmit` 会通过 `additionalContext` 提示当前桌面会话在开始与最终答复前分别查询 `agent-titles.title_list`，核对本轮标识和当前标题后用 `codex_app.set_thread_title` 同步。每轮最多额外调用四次工具。提示中不包含标题或对话内容。需要当前会话已加载新版 MCP 和桌面工具并实际调用改名工具；钩子本身只能更新本地持久化数据，不能直接刷新 Codex 界面，因此助手未执行提示、工具不可用或改名冲突时，侧栏仍可能延迟刷新。

### 3. 设置标题、进度和保护方式

在「设置」选择常用效果，或展开「调整标题与进度」微调，然后查看同页示例并点「保存设置」。保存只影响后续同步；整理旧标题需在「会话」中主动开始。

三个效果的预设组合为：日常推荐使用标准详略与执行阶段；窄侧栏使用简洁详略与基础状态；少打扰保留阶段并隐藏已完成标记。它们使用「项目摘要＋任务」命名方式，不更改名称保护和客户端专属设置。当前全局设置与某个预设匹配时会显示为已选。

| 选项 | 可选值及效果 |
| :--- | :--- |
| 表达详略 `titleLength` | 简洁 `short`、标准 `standard`（默认）、详细 `detailed` 决定优先保留多少信息，各档没有单独的硬性字数限制。 |
| 标题总字数上限 `llm.maxTitleChars` | 在「设置」→「调整标题与进度」设置，所有客户端和三档共用。默认 60 字，可设 8–80 字。自动标题按可见字符（字素）计数，包含进度标记、分隔符和空格。手动名称保留原文。 |
| 命名风格 `titleStyle` | 主题 `topic`、动作 `action`、提问 `question`、结果 `result`、自然表达 `natural`、关键词＋项目摘要 `keywords`、项目名 `project`。 |
| 关键词分隔符 `keywordSeparator` | 「关键词＋项目摘要」默认使用中等圆点 `•`。在「更多设置」中可选 `·`、`‧`、`•`、`●`、`▪`、`›` 或 `│`。已保存的选择会保留，旧箭头 `▸` 对应新版 `›`。需要替换已有自动标题的分隔符时，使用「仅调整标题样式」。 |
| 进度样式 `prefixStyle`、进度位置 `prefixPosition` | 表情符号 `emoji`、简洁符号 `plain`、中文标签 `bracket`、专注模式 `focus`（完成后隐藏状态标记）、隐藏进度 `off` 或自定义 `custom`（单项留空可隐藏）。位置为标题前 `prefix` 或标题后 `suffix`。 |
| 进度详略 `progressMode` | 基础 `basic`（默认）、阶段 `stage` 或详细 `detailed`。可按客户端覆盖。隐藏进度或将进行中标记留空时，侧栏不显示阶段和步数。 |
| 疑似停滞提醒 `stallMinutes` | 全局设置，默认 30 分钟。可设为 5–1440 的整数，填 `0` 关闭提醒。 |
| 名称保护 `protectionMode` | 严格保护 `strict`（默认）优先保留已有改名。智能识别 `smart` 更信任客户端标明的自动名称。只更新进度 `status-only` 保留正文，仅手动修改 `manual` 停止自动修改。 |
| 项目简称 `projectAliases` | 全局共用，最多 100 条。简称限 1–32 字，不能包含标题分隔符、换行、斜杠或反斜杠。 |
| 在本机学习手动改名 `learnPreferences` | 默认关闭。开启后收集表达详略和写法统计，建议须确认并保存。 |

读取 v1 配置时，旧版内置的 22 和 28 会按 60 处理，其他有效的自定义值保留。可用 `agent-title-sync config --max-title-chars 60` 设置全局上限。DeepSeek Harness 还受客户端的 UTF-8 字节上限约束，默认 80 字节。例如 `⏸️` 算 1 个字素，占 6 字节。

「关键词＋项目摘要」左侧只放一个可辨识的项目名、产品名或主题，右侧简述具体动作，如 `Magpie • 配置 gemini-4-neon1`。工具在本地拼接简洁、标准和详细三档标题。首次自动命名失败时，工具尝试按所选分隔符整理已核实的原生标题。无法可靠拆分时优先保留原生标题，仅有提问时可显示「待摘要」临时标题。

所有客户端的「关键词＋项目摘要」简洁档都会估算侧栏宽度，优先选择同一项目下较短的完整标题。右侧摘要通常以 4–7 个汉字为目标。偏长时，工具在原超时内最多追加一次模型请求，只发送项目名和摘要。若精简失败则保留完整候选。支持进度阶段的客户端在空间紧张时先省去步数和阶段文字。实际可见范围取决于侧栏宽度和字体缩放。

在「会话」每条会话的「更多」操作中，可设为「锁定正文」（仍更新进度）或「完全锁定」（连进度也保持不变）。通过工具手动改名默认锁定正文。AI 重算和批量重命名会跳过锁定的名称，需要自动改名时先解锁。

在「全部状态」下选择「标题受保护」可查看每条会话的原因。「标题来源待核实」只列出暂时无法确认来源的标题，不代表你改过名。Codex 索引或 Antigravity 首轮记录晚到时，工具会在后续事件中复核；有充分证据时恢复自动命名。若你确认某条标题可以改写，选择「更多 → 未锁定」，页面会定位到该会话。点「AI 重算」查看建议，确认采用后才写入。

### 4. 预览、勾选与撤销

在「设置」保存最新配置，打开「会话 → 整理已有标题」，选择客户端和整理方式。要覆盖所有已接入的客户端，选择「全部 Agent」。

| 整理方式 | 适用场景 |
| --- | --- |
| 按当前设置全部重新生成 | 更换摘要模型或命名规则后，为所有符合条件的会话重新生成标题，包括已按当前规则命名的会话。全量扫描不受 500 条限制。 |
| 仅更新旧版标题 | 只处理工具按旧规则生成的标题。缺少版本记录时，通过旧批量报告、历史日志和候选标题核实来源。 |
| 仅调整标题样式 | 用本地缓存调整标题和进度标记，不调用模型。 |

全量重新生成时，先查看只读扫描结果。工具跳过手动命名、锁定、运行中或离线的会话，以及已停用或禁止自动改名的客户端。若要处理离线会话，请启动相应客户端后刷新名单。

1. 核对可处理数量，点「生成全部预览」。确认后才会调用摘要模型，可能产生费用。生成预览不会改写标题。
2. 查看生成进度。点「暂停」后，已发出的请求会继续完成。点「继续生成」只处理剩余名单。失败项可单独重试。
3. 在同一张表中比较原名和建议标题。逐条勾选或点「全选可采用项」，再点「采用所选预览」并确认写入。工具会在写入前保存快照，如需恢复，点「撤销这次写入」。撤销时会跳过后来被修改或完全锁定的会话。

全量预览和旧版标题预览分别保存在本机，不含对话正文或密钥。重新打开页面、切换客户端或保存设置都不会自动重算或写入。名称、状态或规则变化导致预览失效时，可手动重新生成。

命令行中，`restyle` 使用本地缓存，`backfill` 可能调用付费摘要模型，`reconcile` 只核对 Codex 进度。写入前会再次检查标题是否变动，结果分别列出成功、跳过和失败项。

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

管理台默认空闲 45 分钟自动退出。在「设置 → 更多设置 → 管理台运行时间」可设为 5–1440 分钟，填 0 则始终运行。关闭浏览器标签页后，管理台仍会在后台运行一段时间。需要立即退出时，选择「诊断 → 高级操作 → 退出面板」。

```bash
node --no-warnings ./bin/agent-title-sync.mjs ui
```
- **Windows 用户**：可直接双击仓库根目录的 `launch-ui.vbs`，**无黑框静默拉起浏览器**打开管理控制台。
- 面板包含「会话」「诊断」和「设置」。整理已有标题、标题历史与 Codex 遗漏检查分别从对应会话或诊断入口进入。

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
| `title_list` | 按 `agent`、`status`、`query` 筛选。`status=protected` 查看受保护标题，`status=unverified` 仅看来源待核实的标题。传 `duplicates=true` 仅看同名会话。`attention` 优先于 `status`，传 `attention` 看待处理项，或传 `permission`、`waiting`、`review`、`error`、`stalled` 精确筛选。支持 `limit`、`offset` 分页和 `includeInternal` 显示子任务 |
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
agent-title-sync list [--agent AGENT] [--status running|waiting|done|error|untagged|protected|unverified] [--query TEXT] [--limit 20] [--offset 0] [--include-internal]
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

- **Antigravity & DeepSeek Harness**：走官方 RPC / 进程内 Cordis API，标题和状态均支持**实时热更新**。DSH 安装或更新后请重载插件或重启 DSH。会话被客户端占用时，历史补算会跳过该条。退出会话后再试。无法找到兼容的全局 DSH CLI 时保留原名，实时插件仍可用。
- **Claude Code**：`UserPromptSubmit` 走官方 `hookSpecificOutput.sessionTitle` 即时生效；`Stop` 阶段通过追加标准 `custom-title` 写入会话 `.jsonl`，在 `--resume`、重开列表或桌面端刷新时生效。
- **Codex Desktop / OpenCode / WorkBuddy** 的持久化存储和侧栏缓存可能不同步。即使写入成功，工具也无法保证客户端何时刷新。
- **Cursor**：通过 `~/.cursor/hooks.json` 实时捕获提交与停止事件，在统一 Web 看板与 MCP 中维护中文标题与状态（Cursor 私有 IndexedDB 侧边栏暂不做侵入式修改）。
- **彻底卸载**：运行 `node --no-warnings ./bin/agent-title-sync.mjs hooks uninstall all` 即可无残留清除所有本工具写入的钩子与插件链接，原配置备份位于 `~/.agent-title-sync/backups/`。

---

## 本地测试与源码打包

```bash
npm test
```

使用 Node 内置 `node:test`，零依赖覆盖前缀解析、可见字符与字节上限、全对话弧线抽样、多帧 Zstd 读写、README 配图校验以及临时目录隔离的 8 大 Agent 钩子幂等挂载/卸载测试。

维护者发布时，更新 `package.json` 的版本并在 [RELEASE_NOTES.md](./RELEASE_NOTES.md) 添加对应的 `## vX.Y.Z` 章节。确认发布后，给目标提交打上同版本标签并推送标签。[发布工作流](./.github/workflows/release.yml) 会校验版本和数据格式，在 Windows、Linux、macOS 上分别用 Node 22 和 24 测试，再打包、解压复测并发布带清单的 ZIP、SHA-256 校验文件和更新日志。

本地复核时，把 `vX.Y.Z` 换成实际标签，指定一个新文件名。脚本只打包该提交中的文件，并生成在线更新所需的清单。

```bash
node scripts/package-release.mjs --ref vX.Y.Z --output ../agent-title-sync-vX.Y.Z.zip
```

## 社区友链

- [LINUX DO](https://linux.do/) — 新的理想型社区

## License

[MIT](./LICENSE)
