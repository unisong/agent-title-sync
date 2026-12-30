## v1.6.4

- 修复 Codex 已完成的会话被改成 ❌ 的问题。结束钩子、摘要生成和后台核对会检查同一轮的完成记录与桌面标题写入回执，避免旧轮报错或中途进度覆盖最终结果。
- 改进对历史报错、条件提示、重试成功和零失败统计的判断。摘要模型返回的状态不会单独触发 ❌，仍会标记明确的执行失败和用户中断。
- 更新标题正文时保留已确认的 📋 待验收和 ⏸️ 等回复状态，继续保护手动名称。

**升级方法**

保存设置并等批量任务完成，在管理台页眉选择「检查更新」→「立即更新」。手动安装请下载下方带版本号的 ZIP，完整解压到独立目录。

**English**

- Fixed a Codex issue that changed completed sessions to ❌. The stop hook, summary worker and background checks now use the same turn’s completion record and confirmed desktop title write. Late errors from earlier turns and progress notes no longer override the final result.
- Improved handling of past errors, conditional advice, successful retries and zero-failure counts. A summary model response alone cannot mark a Codex turn as failed. Explicit failures and user interruptions retain distinct markers.
- Preserved confirmed 📋 review and ⏸️ waiting states when refreshing the title text. Manual names remain protected.

Save settings, let batch jobs finish, then select **Check for updates → Update now** in the console header. For manual installation, extract the versioned ZIP below to a dedicated folder.

## v1.6.3

- 修复 Codex 在首问含网址、Markdown 转义或特殊空格时只显示进度、漏生成摘要的问题。Antigravity 首轮记录延迟到达时也会复核标题来源，保护手动名称。
- 管理台支持为同一接口选择并分别测试主模型和备选模型。主模型请求失败、超时或返回无效标题时，工具会尝试备选模型。
- 后台会检查最近 24 小时内遗漏的首次摘要，核实来源和完成状态后最多补算 3 次。补算可能产生模型费用。会话列表会显示核实和补算进度。
- 调整窄侧栏标题长度，修复进度图标重复和部分已完成任务被标记为失败的问题。改进 Windows 并发写入和 DeepSeek Harness 会话同步，在线演练场新增批量试跑。

**升级方法**

从 v1.6.1 或 v1.6.2 升级时，保存设置并等批量任务完成，在管理台页眉选择「检查更新」→「立即更新」。手动安装请下载下方带版本号的 ZIP，完整解压到独立目录。使用 DeepSeek Harness 时，升级后请重载插件或重启客户端。

**English**

- Codex now recognizes opening prompts with URLs, Markdown escapes and unusual whitespace. Antigravity rechecks delayed first-turn records. Both preserve manual names.
- Choose and test a primary and a fallback model on the same endpoint. A failed request, timeout or invalid title triggers a fallback attempt.
- Background recovery verifies the title source and completed turn before retrying a missing first summary from the past 24 hours. Up to three background attempts may incur model charges. The session list shows recovery status.
- Compact titles fit narrow sidebars better. This release fixes repeated progress icons and false failure markers, improves concurrent writes on Windows and DeepSeek Harness sync, and adds batch previews to the live playground.

In v1.6.1 or v1.6.2, save settings, let batch jobs finish, then select **Check for updates → Update now** in the console header. For manual installation, extract the named ZIP below to a dedicated folder. Reload the DeepSeek Harness plugin or restart that client after upgrading.

## v1.6.2

- 本地 Web 管理台新增页眉 `EN / 中文` 界面语言切换（支持 `?lang=en|zh`、本地记忆与浏览器语言自动识别），同时保留现有会话标题和严格保护逻辑不变。
- 新增 **Nebius Token Factory**、**Ollama (Local)**、**DeepSeek**、**OpenRouter** 一键接口预设与可选只写 API 密钥输入：支持在 Web 管理台「设置 → AI 摘要模型」一键填充，也支持 CLI `init --preset <name>` 与 `config --preset <name> --api-key <key>`，并自动识别 `NEBIUS_API_KEY` / `DEEPSEEK_API_KEY` / `OPENROUTER_API_KEY` 环境变量。
- 新增零依赖双语在线交互演练场（`site/`，配套 GitHub Pages 自动部署工作流），支持 8 客户端前后对比、免 Key 即时演示、Nebius / Ollama 真实开源模型实测、侧栏宽度自适应预览与纯本地 `.jsonl` 会话解析。
- 统一 `package.json` 与文档中的 Node.js 版本声明为 `>=22.15.0`，并更新项目主页链接为在线演练场。

**English**

The local Web Console now includes an `EN / 中文` header language toggle (supporting `?lang=en|zh`, saved preference, and automatic browser locale detection) without altering session titles or existing protection rules. Added one-click provider presets for **Nebius Token Factory**, **Ollama (Local)**, **DeepSeek**, and **OpenRouter** plus an optional write-only API key field in **Settings → AI Summary Model** and CLI flags (`init --preset`, `config --preset --api-key`), along with automatic environment-variable fallback for `NEBIUS_API_KEY`, `DEEPSEEK_API_KEY`, and `OPENROUTER_API_KEY`. Also added a self-contained bilingual Live Playground (`site/` with a GitHub Pages workflow) and aligned the declared Node.js engine requirement to `>=22.15.0`.

## v1.6.1

- 管理台可以检查正式版，确认后下载安装、重启并核对版本。每日检查可在「设置 → 更多设置」中开启，默认关闭。
- 正式版 ZIP 支持校验和回退。检测到本地文件改动时保留当前目录，Git 安装仅允许安全快进。
- 修复 Windows 使用短路径时误判 Git 仓库根目录、无法在线更新的问题。
- 修复 Codex 将已重试通过的任务误判为异常的问题，保留本轮已确认的完成或待验收标记。

**首次升级**

使用 Node.js 24 LTS 或 22.15 以上的 22.x 版本。v1.5.4 及更早版本请先退出旧管理台，下载带版本号的 ZIP，完整解压到新目录。Windows 可双击 `launch-ui.vbs`。其他平台在该目录运行 `node --no-warnings ./bin/agent-title-sync.mjs ui`。从旧目录迁移后，重新连接 MCP，并重新加载直接引用旧路径的常驻插件。设置和标题历史仍在用户目录。

**English**

The console can check for releases and install an update after confirmation. Daily checks are opt-in. ZIP installs support rollback, and Git installs require a clean fast-forward. The updater now recognizes Windows short paths to the same repository. Codex no longer treats a successful retry as a failure.

When upgrading from v1.5.4 or earlier, close the old console, download the named ZIP and extract it to a new folder. With Node.js 24 LTS or 22.15+ on the 22.x line, run `node --no-warnings ./bin/agent-title-sync.mjs ui`. On Windows you can double-click `launch-ui.vbs`. Reconnect MCP and update any plugins that point to the old path.
