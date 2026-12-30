<div align="center">

# Agent Title Sync

**Name sessions in your language and see task progress in the titles of Codex, Claude Code, Antigravity and other coding agents.**

[![Node.js >= 22.15](https://img.shields.io/badge/Node.js-%3E%3D22.15-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-0ea5e9)](#key-features)
[![Agents 8+ Built-in](https://img.shields.io/badge/Agents-8%2B%20Built--in%20%7C%2015%2B%20Compatible-8b5cf6)](#supported-agents-matrix)
[![MCP Ready](https://img.shields.io/badge/MCP-9%20Tools-10b981)](#mcp-integration-9-tools)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b.svg)](./LICENSE)

[简体中文](./README.md) | **English**

**[Live Playground](https://unisong.github.io/agent-title-sync/)** · **[Download the latest release](https://github.com/unisong/agent-title-sync/releases/latest)** · [Updates and rollback](#upgrading-and-checking-for-updates) · [CLI setup](#cli-setup)

</div>

## Download and start

1. Install [Node.js](https://nodejs.org/). We recommend **24 LTS**. In-app updates require **22.15.0** or later. Under **Assets** on the [official release page](https://github.com/unisong/agent-title-sync/releases/latest), download `agent-title-sync-vX.Y.Z.zip`. Extract the entire ZIP to its own permanent folder. No Git or `npm install` required. GitHub's automatic `Source code` archives lack the manifest needed for in-app updates.
2. On **Windows**, double-click `launch-ui.vbs`. On **macOS or Linux**, or if Windows scripting is unavailable, run `node --no-warnings ./bin/agent-title-sync.mjs ui` in the extracted `agent-title-sync` directory.
3. Click **`EN`** in the console header (or open `/?lang=en`) to switch the UI between English and Chinese (auto-detected from browser locale). Under **Settings → AI Summary Model**, pick a one-click preset (**Nebius Open Models**, **Ollama**, **DeepSeek**, or **OpenRouter**) or enter any OpenAI-compatible Base URL, optional API key, and model ID. Under **Diagnostics**, select **Install / Repair** for each client you use.
4. **For Codex**, type `/hooks` in the CLI. Review and trust the four Agent Title Sync hooks. Once the console shows **4/4**, start a new chat with a specific task. Progress may appear first. The title awaits the model's response, and the client controls when the sidebar refreshes.

**Already installed?** Starting with the v1.6.1 release, select **检查更新** (Check for updates) in the console header. Users on v1.5.4 or earlier need a [one-time manual upgrade](#upgrading-and-checking-for-updates).

Automatic naming works with the console closed. Strict protection preserves manual names and titles of uncertain origin by default. To freeze progress too, choose **更多 → 完全锁定** (More → Full lock) on the session row.

<img src="./assets/console-sessions.png" width="100%" alt="Sessions console with sample titles, progress and tasks that need attention" />

---

## The Problem

When running multiple local AI coding agents side by side (**Claude Code, OpenAI Codex, Antigravity, OpenCode, Cursor, Gemini CLI, DeepSeek Harness, WorkBuddy**), native session sidebars share four persistent pain points:

1. **Forced English / unreadable titles**: Background title generators ignore `CLAUDE.md` / `AGENTS.md` instructions and frequently produce verbose English titles even when you work in Chinese, Japanese, or Korean.
2. **Stuck on Turn 1 noise — or hijacked by a late side question**: Pasting a stack trace or file path locks the title to `# Files mentioned by the user...`; conversely, naive re-titlers overwrite the whole session title when you ask a quick side question on Turn 5.
3. **Zero task-status visibility**: With 10+ sessions open across tools, you cannot tell at a glance which session is still running (`⏳`), waiting for your approval/answer (`⏸️`), finished (`✅`), or errored (`❌`).
4. **Pure MCP cannot fire deterministically**: MCP tools rely on the LLM remembering to call them; they cannot react automatically on prompt submit, permission prompts, or unexpected interruptions.

**Agent Title Sync** combines lifecycle hooks and native plugins with a conversation summarizer, a standard MCP server (9 tools), and an on-demand Web Console. Each client controls when its sidebar refreshes.

## Recommended settings and title management

### Restore a title or distinguish duplicate sessions in Sessions

- Expand **More** (更多) on a session row and select **Title history** (标题历史). Compare prior versions, then select **Confirm restore** (确认恢复). This restores only that session's title text and keeps its current progress. Offline and fully locked sessions are read-only.
- Title history is stored locally in `~/.agent-title-sync/state.sqlite`. To undo a batch, open **Sessions → Organize existing titles** (会话 → 整理已有标题) and use its write record and snapshot.
- Select **Duplicates only** (仅看同名) to see matching titles in the same working directory. Matching ignores progress markers, letter case and extra whitespace. The tool first checks the session's cached title candidates, then valid saved previews. Select **Distinguish duplicates** (区分同名) to compare the original and suggested text. You can accept the suggestion, keep the original or rename manually. Accepting a suggestion locks the text and still allows progress updates. With no suitable candidate, the original stays in place. Checking for duplicates never calls the model or renames a session automatically.

### Choose a recommended effect in Settings

- Choose **Daily** (日常推荐), **Compact sidebar** (窄侧栏) or **Quiet** (少打扰). Presets change only global title and progress styles. Client-specific settings and title protection stay intact. Review the preview and select **Save settings** (保存设置) to use a preset for future titles. Existing titles are never rewritten automatically.

<img src="./assets/console-settings.png" width="100%" alt="Settings console with title and progress presets and a sample sidebar preview" />

- Use **Adjust title and progress** (调整标题与进度) to change the naming style, detail level, shared title limit, progress markers and protection. Project aliases and learning from manual renames are under **More settings** (更多设置).
- In **Settings → AI Summary Model**, choose **Load available models** to list the models returned by the saved endpoint’s `/models` API. Set **Select a model for** to **Fallback model**, then search the list or enter an ID manually. Save to enable the fallback, or clear the field and save to disable it. **Test primary** and **Test fallback** each call the selected model independently. Charges may apply.
- Both models use the same endpoint and API key. With Magpie, choose models from different providers. For automatic titles, single regenerations and batch previews, a failed request, timeout or invalid title triggers one fallback attempt. The next generation starts with the primary again. If both return 401 or 403, check the gateway sign-in, API key and model access.
- Learning from manual renames is off by default. Enable it under **More settings** to collect local suggestions. Adopting and saving a suggestion never changes existing titles. Forgetting a suggestion or clearing statistics does not remove title history.

## Task progress and actions

In **Session** (会话), select **Needs my attention** (需要我处理) to see all outstanding tasks, or filter by permission requests, pending decisions, reviews, failures or possible stalls. Click the active filter again to clear it. Counts include all pages matching the selected client, search and subtask scope. Each flagged session shows a reason, with the last activity and step when available. The list refreshes about every 20 seconds while visible and idle.

Choose progress detail under **Settings → Adjust title and progress** (设置 → 调整标题与进度). A stage such as `🧪 测试中` reflects recorded activity. Detailed mode adds the number of completed steps and the total only when a plan provides both, as in `🧪 测试中 2/5`. Missing data falls back to the stage or basic status.

- Codex and Claude Code check sidebar progress roughly every 20 seconds while the updated Web Console or MCP server runs. Codex also requires `agents.codex.reconcile` to be enabled.
- DeepSeek Harness updates through native plugin events. Other clients retain basic status markers.
- A possible stall only prompts a review. It never renames a session or stops a process. The check requires current-turn activity records followed by the configured period of inactivity. It skips sessions with insufficient evidence, tools still running or an explicit request for input.

## Upgrading and checking for updates

**Upgrading from v1.5.4 or earlier?** Exit the old console via **诊断 → 高级操作** (Diagnostics → Advanced actions). Follow [Download and start](#download-and-start) to extract and launch the new ZIP in a separate folder. Keep the old folder if it contains local changes. Git users can update their checkout to the release tag manually. If MCP or a persistent plugin points directly to the old folder, update its path and reconnect or reload it.

**On v1.6.1 or later**, save settings and let any batch jobs finish. Select **检查更新** in the local console header and read the summary or open **完整更新日志** (Full release notes). Confirm with **立即更新** (Update now). The console downloads the official Release ZIP, verifies the SHA-256 digest, version and file manifest, then installs, restarts and checks the running version. If Windows reports the folder is in use, close terminals using that folder and retry.

- **Automatic checks are off by default.** Enable and save the option under **设置 → 更多设置 → 版本更新** (Settings → More settings → Version updates). When you open the console or enable the option, the console checks GitHub only if this is the first check or the last one was at least 24 hours ago. The header shows available updates. Installation always requires your confirmation.
- **ZIP installations** update in place only when the original folder contains `.agent-title-release.json` and its files are unchanged. If files were added, removed or edited, keep the folder and extract the new release separately.
- **Git installations** require a clean local `main` tracking `origin/main` on the official HTTPS repository. The branch must be able to fast-forward to the verified release tag. Use Git manually if you have local changes, additional commits or divergent history.
- **Verify the update.** **本机版本一致** means only that the page, console and local files match. Check the background sync and MCP reports under **诊断 → 版本与更新** (Diagnostics → Version and updates). Allow about 40 seconds for background services to reload. Reconnect `agent-titles` if versions still differ or the MCP transport changed. Reload persistent plugins.
- **Rollback.** The console keeps the previous working version and attempts to restore it if the new version fails to start. To restore it yourself, select **回退至 v…** (Roll back) under **诊断 → 版本与更新** and confirm. A Git rollback requires an unchanged checkout and moves only the local branch. It never pushes to the remote.

Updates and rollbacks preserve settings and session history in `~/.agent-title-sync/`. Consider backing up `config.json` and `state.sqlite` first. If the data format is incompatible, installation stops. Follow the release notes for migration instructions. Older installations using `state.json` import it into SQLite on first access and keep the original file.

---

## Architecture

<p align="center">
  <img src="./assets/architecture.svg" width="100%" alt="Agent Title Sync Architecture" />
</p>

### Key Features

- **Status before or after the title**. Default markers cover `⏳` running, `⏸️` awaiting a reply, `🔐` awaiting permission, `📋` awaiting review, `✅` done, `❌` error, `⏹️` interrupted and `⚪` unknown. Detection depends on client events and the assistant's reply.
- **Independent topic and progress updates**. The model samples the opening request, intermediate turns and latest prompt. It can return `keepTitle` for a side question. By default, it attempts a title on turns 1 and 3. An opening greeting defers generation until the first task.
- **Recovery for a missing first summary**. Hooks save a pending task before starting the first summary. The running MCP server or Web Console checks for pending tasks periodically. Successful automatic naming hooks can also initiate a check. Each check retries up to one completed, verified conversation from the last 24 hours. Each task gets up to three background generation attempts, with at least five minutes and then one hour between attempts. Model charges may apply. Continuing the conversation can retry beyond the scheduled turns. The live DSH plugin retries on subsequent events.
- **Manual rename protection**. Strict protection is on by default. Before writing, the tool checks the current name against its last write. It preserves external edits and names of uncertain origin. When a client omits the source, native auto-generated names may also be protected.
- **Cross-platform**. The core uses Node.js `>= 22.15` on **macOS, Linux, and Windows**. No npm install is needed in this project. Offline DSH v4 writes use the storage service bundled with a compatible, globally installed DSH CLI.
- **Scoped hook installation**. The installer manages entries tagged `agent-title-sync` and keeps backups of existing configurations in `~/.agent-title-sync/backups/`.
- **Selective batch updates**. Preview, select sessions and apply. The tool saves a title snapshot before writing and skips subsequent edits on undo.
- **Multi-Language Support**: Configurable output language (`zh-CN`, `ja`, `ko`, `en`) using any OpenAI-compatible fast model (Ollama, LM Studio, Magpie, DeepSeek, Gemini Flash, Claude Haiku, GPT-4o-mini).

---

## Supported Agents Matrix

### Built-In Out-of-the-Box Adapters (8 Major Local Agents)

| Agent | Integration Point | Trigger Events | Native Write Target |
| :--- | :--- | :--- | :--- |
| **Claude Code** (CLI / Desktop / VS Code) | `~/.claude/settings.json` Hooks | `UserPromptSubmit`, `PermissionRequest`, `Stop`, `StopFailure` | `hookSpecificOutput.sessionTitle` + JSONL `custom-title` |
| **OpenAI Codex** (CLI / Desktop / IDE) | `~/.codex/hooks.json` Hooks | `UserPromptSubmit`, `PermissionRequest`, `Stop`, `Interrupt` | Dual-write `session_index.jsonl` + `state_5.sqlite` (`threads.name`) |
| **Google Antigravity** (Desktop / IDE / `agy`) | `~/.gemini/config/hooks.json` | `PreInvocation` (`invocationNum==0`), `Stop` | Official local RPC `ConversationService/UpdateConversation` while online, cached titles while offline |
| **OpenCode** (TUI / Desktop) | `~/.config/opencode/plugins/agent-title-sync.mjs` | `session.status`, `session.idle`, `session.error`, `permission.asked` | `opencode.db` (`session.title`) |
| **Cursor** | `~/.cursor/hooks.json` | `beforeSubmitPrompt`, `stop` | Unified Web Console & MCP sidecar index (non-blocking `{"continue": true}`) |
| **Gemini CLI** (`@google/gemini-cli`) | `~/.gemini/settings.json` Hooks | `BeforeAgent`, `AfterAgent` | `~/.gemini/tmp/*/chats/session-*.json` (`title`, `summary`) |
| **DeepSeek Harness (DSH)** | Native Cordis Plugin (`cordis.patch.yml`) | `session/event` (`user/message`, `turn/end`) | Live `ctx.sessionTitle.rename()` after the callback returns. Offline v4 writes require an exclusive DSH handle. Delegated sessions are skipped. |
| **WorkBuddy / CodeBuddy** | `~/.workbuddy` / `~/.workbuddy-ai` / `~/.codebuddy` `settings.json` | `UserPromptSubmit`, `PermissionRequest`, `Stop` | `workbuddy.db` / `codebuddy.db` (`sessions.title`, `custom_title`) |

### Compatible & Extensible Ecosystem (15+ Agents)
Any agent supporting **MCP stdio** or **command hooks** works immediately with `agent-titles` MCP and can add a native storage adapter in ~30 lines under `src/adapters/`:
- **Windsurf (Cascade)**, **Cline / Roo Code / Kilo Code**, **Zed Agent**, **Goose**, **Pi / Pi-Desktop**, **Crush**, **Aider**, and **Magpie Library** for centralized MCP distribution.

---

## CLI setup

`package.json` specifies **Node.js `>= 22.5.0`**. We recommend **24 LTS**. On the 22.x line, choose **22.15.0 or later** for built-in SQLite and Zstd support without extra flags.

```bash
git clone https://github.com/unisong/agent-title-sync.git
cd agent-title-sync

# Auto-detect installed agents & local OpenAI-compatible gateways (Ollama / LM Studio / Magpie)
node --no-warnings ./bin/agent-title-sync.mjs init

# Configure with Ollama (free & local) and install hooks for detected agents
node --no-warnings ./bin/agent-title-sync.mjs init \
  --base-url http://127.0.0.1:11434/v1 \
  --model qwen2.5:3b \
  --lang en \
  --install-hooks

# Or use a built-in provider preset (nebius | ollama | deepseek | openrouter)
export NEBIUS_API_KEY="your-key"
node --no-warnings ./bin/agent-title-sync.mjs init --preset nebius --lang en --install-hooks

# Verify model connectivity & hook health
node --no-warnings ./bin/agent-title-sync.mjs status --test-llm

# Launch the local Web Console (45-minute idle exit by default)
node --no-warnings ./bin/agent-title-sync.mjs ui
```

Under **Settings → More settings → Console runtime**, set the idle timeout to 5–1440 minutes or `0` to keep the console running. The default is 45 minutes. Closing the browser tab leaves the service running until it times out. To exit immediately, select **诊断 → 高级操作 → 退出面板** (Diagnostics → Advanced actions → Exit console).

- **Codex** — After installation or a command change, open the console. On Windows choose **打开 Codex CLI**. If all pending hooks belong to Agent Title Sync, choose **2. Trust all and continue** and press Enter. Once the console shows **4/4**, close the CLI and send a specific task in a new Codex Desktop chat.

  For individual review, choose **1. Review hooks** or type `/hooks` at the prompt. Each row shows installed, active and pending counts. Select a row with a positive **Review** count and press Enter to inspect the command. The four events are `UserPromptSubmit`, `PermissionRequest`, `Stop` and `Interrupt`.

  **4/4** confirms trust and activation. Check **诊断** for the latest event, write and AI summary. If events are missing, fully restart Codex and send a message. Existing chats are evaluated on subsequent messages. To regenerate a protected title, select **更多 → 未锁定** in its row, then **AI 重算** to preview and adopt a suggestion.

  If the Windows Desktop CLI closes at startup with `no complete local package`, the console detects support for `--no-daemon` and includes it automatically. Expand **在 PowerShell 中手动启动** for the full command. For older entries labeled `Unnamed hook`, check the path for `.agent-title-sync/run.mjs`. Use **诊断 → 挂载 / 修复** for outdated commands. If you use a custom `CODEX_HOME`, launch both applications with the same directory.

  Run `node --no-warnings ./bin/agent-title-sync.mjs hooks status codex` to check `untrusted`, `disabled`, or `unverified` (Codex could not return `hooks/list`). Installation reports `ok` when the configuration was written and `ready` when Codex has confirmed trust and activation for all four hooks.
- **Antigravity:** The client does not identify who named a conversation. On the first `PreInvocation` within 30 seconds of creation, the tool checks the first transcript message, any hook prompt, and the original title. A timestamped explicit user input at step zero can verify the first turn even without a hook prompt or shared words across languages. The tool allows one initial transition from summary to native title, preserves later edits, and retains the first observation across repeated starts and early stops. Late transcripts can be checked on a subsequent hook. Legacy locks require an unchanged initial write within five seconds of creation, matching input times and no later name changes. Uncertain titles remain protected. If the local RPC address stops working, the adapter searches `~/.gemini/antigravity/daemon/hub_*.json` for a live instance and refreshes its cached connection.
- **Clients with unknown title origin:** Gemini CLI, Cursor and OpenCode do not expose reliable metadata that distinguishes automatic titles from manual names. Strict protection preserves titles with unknown origin. After confirming a title is automatic, unlock it in Session and choose **AI regenerate**.

The following commands use `agent-title-sync` as shorthand for `node --no-warnings ./bin/agent-title-sync.mjs`. Hooks read the saved rules from `~/.agent-title-sync/config.json`.

### Troubleshooting missing Codex titles or progress

Codex checks the end event and confirmed desktop title write for the same turn. By default, `❌` marks an explicit failure or an unresolved blocker in the final reply, and `⏹️` marks a user interruption. Normal completion preserves confirmed `📋` review and `⏸️` waiting states. Progress notes, past errors, successful retries and conditional advice alone do not mark the turn as failed. The summary model can generate title text but cannot mark a turn as failed on its own.

Starting with v1.5.4, the console hides the setup guide after a successful verification. If only one session keeps its old name, check its row for **标题受保护** (title protected) or a summary error before reinstalling hooks.

Codex runs the naming hooks when you submit a message and when a turn ends. The Web Console can stay closed. Keep your model gateway available. With only a primary model configured, a first-turn worker rechecks the session, title and settings before retrying a network failure, timeout, or HTTP 408, 429 or 5xx once. The retry uses twice the configured timeout, capped at 60 seconds.

Codex Desktop on Windows can write its own title during the first turn. The tool matches the 60-character prompt preview after accounting for escaped URLs, link labels and whitespace. It checks the timestamp and title history, and looks for matching Desktop generation and write events for native summaries. An unknown source pauses automatic edits while the tool verifies the title. Explicit locks, manual edits and unrelated title changes remain protected.

1. Open **Diagnostics → Codex sync diagnostics** (诊断 → Codex 同步诊断) or check `syncHealth.codex` in `agent-title-sync status --test-llm`. Compare the most recent hook and write times, model latency, recent errors and pending corrections. An installed hook may still have missed this turn. Run `agent-title-sync list --agent codex --query <sessionId>` to check the stored title and lock reason.
2. With `agents.codex.reconcile` enabled (the default), the running MCP server or Web Console checks progress in up to 80 Codex sessions from the past 24 hours roughly every 20 seconds. Background recovery also checks pending first summaries and recent previews blocked by older versions. It checks the completed turn and current title, attempts up to six source checks without calling a model, and leaves untracked sessions alone. **Diagnostics → Check missing status** (诊断 → 检查遗漏状态) previews status changes only.
3. If the saved title is current, try switching sessions or refreshing the client. `desktop: "unverified"` means the actual sidebar refresh cannot be confirmed. On the first turn, the hook briefly rechecks for a client overwrite that exactly echoes the opening prompt. If you deliberately use that same text as a name, lock it to avoid ambiguity.

Enable `agents.codex.desktopSync` in the Web Console to prompt the assistant to refresh the Desktop sidebar (off by default). `UserPromptSubmit` adds an `additionalContext` hint asking the current Desktop session to call `agent-titles.title_list` at the start and before its final reply. After checking the turn ID and live name, it can use `codex_app.set_thread_title` to show the result. This adds up to four tool calls per turn. The hint contains no title or conversation text. A session needs the updated MCP server and Desktop tools and must actually call the rename tool. Hooks can update local persisted data but cannot refresh the Codex UI directly, so the sidebar may lag if tools are unavailable, the assistant skips the hint, or the name has changed.

### Title, progress and protection settings

Choose a recommended effect in **Settings** (设置), or open **Adjust title and progress** (调整标题与进度). Review the sample sidebar and select **Save settings** (保存设置). This affects future syncs only. To update existing titles, start that action explicitly from **Sessions** (会话).

The presets use these global combinations: Daily uses standard title detail with task stages; Compact sidebar uses concise titles with basic status markers; Quiet keeps stages but hides completed markers. All three use the project-summary-plus-task style. They do not change protection or client-specific settings. A matching preset is shown as selected.

| Option | Values and behavior |
| :--- | :--- |
| `titleLength` | `short`, `standard` (default) and `detailed` express how much detail you prefer. Each uses the same overall character limit. |
| `llm.maxTitleChars` | Set **Total title character limit** under **Settings → Adjust title and progress**. All clients share the limit, which defaults to 60 and accepts 8–80. Generated titles count visible characters (grapheme clusters), including the progress marker, separators and spaces. Manual names stay intact. |
| `titleStyle` | Choose a topic, action, question, result, natural phrase, keyword + project summary or project name with `topic`, `action`, `question`, `result`, `natural`, `keywords` or `project`. |
| `keywordSeparator` | Keyword + project summary uses the medium bullet `•` by default. Choose `·`, `‧`, `•`, `●`, `▪`, `›` or `│` in **More settings**. Saved choices are preserved, with `▸` mapped to `›`. Use style-only restyling to change separators in existing generated titles. |
| `prefixStyle`, `prefixPosition` | Choose `emoji`, `plain`, `bracket` (Chinese), `focus`, `off` or `custom`. Focus mode hides the marker when a task is complete. An empty custom label hides that state. Place markers at the `prefix` or `suffix` position. |
| `progressMode` | `basic` (default), `stage` or `detailed`, with per-client overrides. Disabling markers or leaving the running marker blank hides stages and counts in the sidebar. |
| `stallMinutes` | Global inactivity threshold in minutes. Defaults to 30. Use an integer from 5 to 1440, or `0` to turn reminders off. |
| `protectionMode` | `strict` (default) prioritizes preserving changed names. `smart` gives more weight to client-reported automatic names. `status-only` limits automatic updates to progress. `manual` disables automatic changes. |
| `projectAliases` | Up to 100 shared rules. Each alias must have 1–32 characters and cannot contain a title separator, line break, slash or backslash. |
| `learnPreferences` | Off by default. Learn from title length and style changes locally. Suggestions require your approval and a settings save. |

When loading a v1 configuration, the tool treats the old defaults of 22 and 28 as 60 and preserves other valid custom values. DeepSeek Harness also enforces a client limit of 80 UTF-8 bytes by default. For example, `⏸️` counts as one grapheme cluster and takes six bytes.

The **keyword + project summary** style puts one recognizable project, product or topic on the left and a short action on the right, as in `Magpie • Configure gemini-4-neon1`. The tool assembles all three title variants locally. If the first automatic summary fails, it tries to format a verified native title with your separator. It keeps a native title that cannot be reliably split or uses a temporary **Pending** label when only the prompt is available.

Across all clients, the short setting for keyword + project summary estimates sidebar space and prefers a shorter complete title for the same project. The summary aims for the width of 4–7 Chinese characters. If it still runs long, the tool may make one extra model request within the original timeout, sending only the project name and summary. It keeps the complete candidate if compression fails. Clients with progress stages drop step counts and stage text first when space is tight. Sidebar width and font scaling affect how much text fits.

In **Session** (会话), use a row's **More** (更多) menu to lock its text while allowing progress changes, or fully lock both. Renaming through the tool locks the text by default. AI regeneration and batch retitling skip protected names.

Filter by **Title protected** to see the reason for each session. **Unverified title source** narrows the list to names whose origin is uncertain, not confirmed manual edits. If the Codex index or first Antigravity transcript arrives late, the tool rechecks it on subsequent events and resumes automatic naming when the evidence matches. To allow changes yourself, choose **More → Unlocked**. The console locates the session so you can select **Regenerate with AI** and review the suggestion before applying it.

```bash
agent-title-sync config --max-title-chars 60
agent-title-sync config --progress-mode detailed --stall-minutes 30
agent-title-sync list --attention attention
agent-title-sync list --attention stalled
agent-title-sync list --duplicates [--agent AGENT]
agent-title-sync history <agent> <sessionId> [--variant VARIANT] [--before-id ID]
agent-title-sync config --agent codex --length short --title-style action --style plain --position suffix --protection strict
agent-title-sync config --agent codex --length inherit
agent-title-sync lock <agent> <sessionId> <true|false|full>
agent-title-sync list --agent codex --limit 25 --offset 0
```

### Organize existing titles and rollback

Save your settings, then open **Sessions → Organize existing titles** (会话 → 整理已有标题). Choose a client and an operation. Select **All agents** (全部 Agent) to include every connected client.

| Operation | When to use it |
| --- | --- |
| Regenerate all with current settings (按当前设置全部重新生成) | After changing the summary model or naming rules, regenerate every eligible title, including those already using the current rules. The full scan has no 500-session cap. |
| Update outdated titles only (仅更新旧版标题) | Update titles the tool generated under older rules. If version information is missing, the tool checks batch reports, event logs and saved candidates to verify the source. |
| Adjust title style only (仅调整标题样式) | Reformat titles and progress markers using local data without calling the model. |

Full regeneration starts with a read-only scan. It skips manually named, locked, running or offline sessions and clients with syncing or auto-renaming disabled. To include offline sessions, start the relevant client and refresh the list.

1. Check the eligible count and select **Generate all previews** (生成全部预览). Confirm to start model requests, which may incur charges. Generating previews leaves existing titles unchanged.
2. Follow the progress. Select **Pause** (暂停) to stop after requests already in flight finish. **Resume** (继续生成) processes only the remaining sessions. You can retry failed items separately.
3. Compare the original and suggested titles side by side. Select individual rows or **Select all applicable previews** (全选可采用项), then choose **Apply selected previews** (采用所选预览) and confirm. The tool saves a snapshot before writing. **Undo this batch** (撤销这次写入) restores the previous titles, skipping sessions that have since changed or been fully locked.

Full and outdated-title previews are saved separately on your computer without conversation text or API keys. Reopening the page, switching clients or saving settings never starts generation or applies titles automatically. If a change to the title, status or rules invalidates a preview, you can explicitly regenerate it.

On the command line, `restyle` uses local data, `backfill` can incur model charges and `reconcile` checks Codex progress only. The tool rechecks titles before writing and reports writes, skips and failures separately.

```bash
# Scan all outdated titles locally, then preview up to ten using the current model.
agent-title-sync backfill --outdated-only --scan-only --limit 0
agent-title-sync backfill --outdated-only --limit 10
# Preview by default. Replace id1,id2 with the selected session IDs before applying.
agent-title-sync backfill --agent codex --limit 15
agent-title-sync restyle --agent codex --limit 15
agent-title-sync reconcile --limit 80
agent-title-sync reconcile --ids id1,id2 --apply
```

Batch writes save a snapshot under `~/.agent-title-sync/backups/`. Use the console's undo button or pass the returned `snapshotPath` to `agent-title-sync restore <snapshotPath>`. Undo skips empty original names, full locks and sessions that have changed since the batch.

---

## MCP Integration (9 Tools)

Register the stdio MCP server in your client config (or via `magpie library mcp add agent-titles --local -- node --no-warnings ~/.agent-title-sync/run.mjs mcp`):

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

| Tool | Usage |
| :--- | :--- |
| `title_status` | Inspect public configuration, hook health and `syncHealth`. Optional `testLlm` and `includeLogs`. |
| `title_list` | Filter with `agent`, `status` and `query`. Use `status=protected` for all protected titles or `status=unverified` for uncertain sources only. Set `duplicates=true` to see only duplicate titles. The `attention` field overrides `status`. Set it to `attention` for all outstanding tasks, or `permission`, `waiting`, `review`, `error` or `stalled` for one category. Use `limit` and `offset` for pagination or `includeInternal` to show subtasks. |
| `title_history` | Read a session's title history with `agent` and `sessionId`. For WorkBuddy, pass the `variant` from `title_list`. If more results are available, use the last item's `id` as `beforeId`. Confirm individual restores in the Web Console. |
| `title_rename` | Change the title or progress manually, or use `regenerate: true` for AI regeneration. |
| `title_lock` | Set `locked: true` to lock the text. Add `fullyLocked: true` to freeze progress too. Set `locked: false` to unlock. |
| `title_config` | Read or update global `stallMinutes`, `projectAliases` and `learnPreferences`. Sending `projectAliases` replaces all aliases with the supplied list of `project` and `alias` pairs. An empty list clears them. Preference learning defaults to off. Specify `agent` for `progressMode`, style and protection overrides or use `inherit` to reset them. Codex also accepts `desktopSync` and `reconcile`. |
| `title_hooks` | Check, install or uninstall a client's hooks. |
| `title_backfill` | Choose `backfill` (default), `outdated` (eligible outdated titles only), `restyle` or `reconcile` in `mode`. Preview by default. Apply to selected sessions with a `sessionIds` array and `dryRun: false`. |
| `title_open_ui` | Launch the local Web Console. |

---

## Tests & Clean Uninstall

```bash
# Zero-dependency test suite (node:test)
npm test

# Cleanly remove all hooks installed by agent-title-sync (leaving other hooks untouched)
node --no-warnings ./bin/agent-title-sync.mjs hooks uninstall all
```

For maintainers, update the version in `package.json` and add a matching `## vX.Y.Z` section to [RELEASE_NOTES.md](./RELEASE_NOTES.md). Once the release is approved, tag the intended commit and push that tag. The [release workflow](./.github/workflows/release.yml) checks the version and data format, runs tests on Windows, Linux and macOS with Node 22 and 24, then packages and retests the extracted ZIP. It publishes the ZIP with its manifest, a SHA-256 checksum file and release notes.

To verify a local build, substitute the actual release tag and a new output filename. The script packages only committed files and adds the manifest required for online updates.

```bash
node scripts/package-release.mjs --ref vX.Y.Z --output ../agent-title-sync-vX.Y.Z.zip
```

## Community Links

- [LINUX DO](https://linux.do/) — Developer & tech community

## License

[MIT](./LICENSE)
