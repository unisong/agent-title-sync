<div align="center">

# Agent Title Sync

**Zero-dependency, cross-platform native-language session titles & live lifecycle status (`⏳ / ⏸️ / ✅ / ❌`) for all your local AI Coding Agents — Hooks + MCP + On-Demand Web Console**

[![Node.js >= 22.5](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-0ea5e9)](#key-features)
[![Agents 8+ Built-in](https://img.shields.io/badge/Agents-8%2B%20Built--in%20%7C%2015%2B%20Compatible-8b5cf6)](#supported-agents-matrix)
[![MCP Ready](https://img.shields.io/badge/MCP-9%20Tools-10b981)](#mcp-integration-9-tools)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b.svg)](./LICENSE)

[简体中文](./README.md) | **English**

<br/>

<img src="./assets/hero-demo.svg" width="100%" alt="Agent Title Sync Before and After Animated Demo" />

</div>

---

## The Problem

When running multiple local AI coding agents side by side (**Claude Code, OpenAI Codex, Antigravity, OpenCode, Cursor, Gemini CLI, DeepSeek Harness, WorkBuddy**), native session sidebars share four persistent pain points:

1. **Forced English / unreadable titles**: Background title generators ignore `CLAUDE.md` / `AGENTS.md` instructions and frequently produce verbose English titles even when you work in Chinese, Japanese, or Korean.
2. **Stuck on Turn 1 noise — or hijacked by a late side question**: Pasting a stack trace or file path locks the title to `# Files mentioned by the user...`; conversely, naive re-titlers overwrite the whole session title when you ask a quick side question on Turn 5.
3. **Zero task-status visibility**: With 10+ sessions open across tools, you cannot tell at a glance which session is still running (`⏳`), waiting for your approval/answer (`⏸️`), finished (`✅`), or errored (`❌`).
4. **Pure MCP cannot fire deterministically**: MCP tools rely on the LLM remembering to call them; they cannot react automatically on prompt submit, permission prompts, or unexpected interruptions.

**Agent Title Sync** combines lifecycle hooks and native plugins with a conversation summarizer, a standard MCP server (9 tools), and an on-demand Web Console. Each client controls when its sidebar refreshes.

## Title history and naming preferences in 1.4

### Restore a title or distinguish duplicate sessions

- In **Session overview**, select **History** (历史) next to a session. Compare the current name with the text, time, source and lock state of earlier versions. Choose one and select **Confirm restore** (确认恢复). This restores the title text for that session and keeps its current task progress. **Lock text after restore** is checked by default. Offline and fully locked sessions are read-only.
- The tool records changes to title text and locks in `~/.agent-title-sync/state.sqlite` on this device. A progress change alone creates no version. For titles from before the upgrade, the tool can recover only verified names from the last 500 log entries. Earlier history may be incomplete. To undo a whole batch, use its snapshot in **Batch repair and logs**.
- Select **Duplicates only** (仅看同名) to see matching titles in the same working directory. Matching ignores progress markers, letter case and extra whitespace. The tool first checks the session's cached title candidates, then valid saved previews. Select **Distinguish duplicates** (区分同名) to compare the original and suggested text. You can accept the suggestion, keep the original or rename manually. Accepting a suggestion locks the text and still allows progress updates. With no suitable candidate, the original stays in place. Checking for duplicates never calls the model or renames a session automatically.

### Set project aliases and preferences in Rules and model

- Under **Project aliases** (项目简称), select **Add alias** (添加简称), enter a project name or absolute directory and its alias, then save the settings. An alias of `Sync` for `agent-title-sync` turns `agent-title-sync · Fix title overwrites` into `Sync · Fix title overwrites`. The original project name remains searchable.
- All clients share aliases. Directory rules cover subdirectories, and the longest matching path wins. The keyword + project summary style replaces only the left side. Other titles match a project name as a whole word. Manual names stay intact. To update existing generated titles, select **Preview title restyling** (预览标题重排), review the changes and select which ones to apply.
- **Learn from manual renames on this device** (在本机学习手动改名) is off by default. Once enabled and saved, it counts only manual renames made through this tool. Each session contributes its latest change. A suggestion for title detail or naming style requires at least three sessions with at least two thirds showing the same trend. Select **Adopt** (采用) to fill in the global default. You can edit the choice before saving it. Changes take effect only after saving.
- Turning learning off keeps the existing statistics. **Forget this preference** (忘记此偏好) clears the data for one suggestion. **Clear learning data** (清空学习数据) removes all local preference statistics. Both actions leave title history, settings and the learning switch unchanged.

## Task progress and actions in 1.3

In **Session overview**, select **Needs my attention** (需要我处理) to see all outstanding tasks, or filter by permission requests, pending decisions, reviews, failures or possible stalls. Click the active filter again to clear it. Counts include all pages matching the selected client, search and subtask scope. Each flagged session shows a reason, with the last activity and step when available. The overview refreshes about every 20 seconds while visible and idle.

Choose **Progress detail** under **Rules and model → Title and progress**. A stage such as `🧪 测试中` reflects recorded activity. Detailed mode adds the number of completed steps and the total only when a plan provides both, as in `🧪 测试中 2/5`. Missing data falls back to the stage or basic status.

- Codex and Claude Code check sidebar progress roughly every 20 seconds while the updated Web Console or MCP server runs. Codex also requires `agents.codex.reconcile` to be enabled.
- DeepSeek Harness updates through native plugin events. Other clients retain basic status markers. After upgrading, restart the console, reconnect MCP and reload persistent plugins.
- A possible stall only prompts a review. It never renames a session or stops a process. The check requires current-turn activity records followed by the configured period of inactivity. It skips sessions with insufficient evidence, tools still running or an explicit request for input.

## Upgrading to 1.2.1

Version 1.2.1 separates the preferred level of detail from the total character limit. The Web Console header shows the version and source fingerprint. When you open, refresh or return to the page, the console compares the page, the running server and the files on disk. “本地已是最新” means all three match. This check never contacts GitHub. If you see “页面可刷新”, reload the page in your browser. If you see “需重启面板”, close and reopen the console.

Before upgrading, close the old console, stop the old `agent-titles` MCP server and back up `config.json` and the existing state files in `~/.agent-title-sync/`. On first access, the new database imports `state.json` into `state.sqlite` and leaves the original file in place. Subsequent changes go to SQLite. Restart the console, reconnect the MCP server and reload any persistent client plugins after updating the code. Existing processes keep running the old code until reloaded.

---

## Architecture

<p align="center">
  <img src="./assets/architecture.svg" width="100%" alt="Agent Title Sync Architecture" />
</p>

### Key Features

- **Status before or after the title**. Default markers cover `⏳` running, `⏸️` awaiting a reply, `🔐` awaiting permission, `📋` awaiting review, `✅` done, `❌` error, `⏹️` interrupted and `⚪` unknown. Detection depends on client events and the assistant's reply.
- **Independent topic and progress updates**. The model samples the opening request, intermediate turns and latest prompt. It can return `keepTitle` for a side question. By default, it attempts a title on turns 1 and 3. An opening greeting defers generation until the first task.
- **Manual rename protection**. Strict protection is on by default. Before writing, the tool checks the current name against its last write. It preserves external edits and names of uncertain origin. When a client omits the source, native auto-generated names may also be protected.
- **Zero npm Dependencies & Cross-Platform**: Built solely on Node.js `>= 22.5` standard library (`node:sqlite`, native `zlib.zstd`, `fetch`, `http`) for **macOS, Linux, and Windows**.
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
| **DeepSeek Harness (DSH)** | Native Cordis Plugin (`cordis.patch.yml`) | `session/event` (`user/message`, `turn/end`) | Live `ctx.sessionTitle.rename()` + multi-frame Zstd `session/title` |
| **WorkBuddy / CodeBuddy** | `~/.workbuddy` / `~/.workbuddy-ai` / `~/.codebuddy` `settings.json` | `UserPromptSubmit`, `PermissionRequest`, `Stop` | `workbuddy.db` / `codebuddy.db` (`sessions.title`, `custom_title`) |

### Compatible & Extensible Ecosystem (15+ Agents)
Any agent supporting **MCP stdio** or **command hooks** works immediately with `agent-titles` MCP and can add a native storage adapter in ~30 lines under `src/adapters/`:
- **Windsurf (Cascade)**, **Cline / Roo Code / Kilo Code**, **Zed Agent**, **Goose**, **Pi / Pi-Desktop**, **Crush**, **Aider**, and **Magpie Library** for centralized MCP distribution.

---

## Quick Start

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

# Verify model connectivity & hook health
node --no-warnings ./bin/agent-title-sync.mjs status --test-llm

# Launch on-demand local Web Console (auto-exits when idle)
node --no-warnings ./bin/agent-title-sync.mjs ui
```

- **Codex:** After installation or a command change, review and trust the four `agent-title-sync` hooks in the Codex CLI's `/hooks` menu. On Windows, upgrade older commands first with `node --no-warnings ./bin/agent-title-sync.mjs hooks install codex`. Check `hooks status codex`: `untrusted` means approval is pending; `unverified` means the local Codex `hooks/list` check was unavailable. The installer never grants trust.
- **Antigravity:** If the previous address stops working, the adapter looks for live local instances in `~/.gemini/antigravity/daemon/hub_*.json` and caches a working connection. While the client is closed, only cached titles are available. Start it again and refresh to reconnect.

The following commands use `agent-title-sync` as shorthand for `node --no-warnings ./bin/agent-title-sync.mjs`. Hooks read the saved rules from `~/.agent-title-sync/config.json`.

### Troubleshooting missing Codex titles or progress

1. Check the Web Console's Codex sync diagnostics or `syncHealth.codex` in `agent-title-sync status --test-llm`. Compare the most recent hook and write times, model latency, recent errors and pending corrections. An installed hook may still have missed this turn. Run `agent-title-sync list --agent codex --query <sessionId>` to check the stored title and lock reason.
2. With `agents.codex.reconcile` enabled (the default), the updated MCP server or Web Console checks up to 80 recent Codex sessions from the past 24 hours roughly every 20 seconds. It checks for an explicit start, request for input, answer, completion or interruption in the current turn. Corrections affect progress only when the title still matches a previous write. They preserve manual text and skip full locks, manual mode and disabled status display. Missing title text still requires a hook or a manual action. Use `agent-title-sync reconcile --limit 80` to preview corrections.
3. If the saved title is current, try switching sessions or refreshing the client. `desktop: "unverified"` means the actual sidebar refresh cannot be confirmed. On the first turn, the hook briefly rechecks for a client overwrite that exactly echoes the opening prompt. If you deliberately use that same text as a name, lock it to avoid ambiguity.

Enable `agents.codex.desktopSync` in the Web Console to request a Desktop sidebar refresh (off by default). `UserPromptSubmit` adds an `additionalContext` hint asking the current Desktop session to call `agent-titles.title_list` at the start and before its final reply. After checking the turn ID and live name, it can use `codex_app.set_thread_title` to show the result. This adds up to four tool calls per turn. The hint contains no title or conversation text. A session needs the updated MCP server and Desktop tools. If tools are unavailable, the assistant skips the hint, or the name has changed, the sidebar may lag until it refreshes.

### Title, progress and protection settings

Choose global or per-agent settings in the Web Console and preview the sample sidebar before saving. Individual overrides can revert to `inherit`. Saving settings affects subsequent syncs. To update existing titles, preview a batch separately.

| Option | Values and behavior |
| :--- | :--- |
| `titleLength` | `short`, `standard` (default) and `detailed` express how much detail you prefer. Each uses the same overall character limit. |
| `llm.maxTitleChars` | Set **Total title character limit** under **Rules and model → Title and progress**. All clients share the limit, which defaults to 60 and accepts 8–80. Generated titles count visible characters (grapheme clusters), including the progress marker, separators and spaces. Manual names stay intact. |
| `titleStyle` | Choose a topic, action, question, result, natural phrase, keyword + project summary or project name with `topic`, `action`, `question`, `result`, `natural`, `keywords` or `project`. |
| `prefixStyle`, `prefixPosition` | Choose `emoji`, `plain`, `bracket` (Chinese), `focus`, `off` or `custom`. Focus mode hides the marker when a task is complete. An empty custom label hides that state. Place markers at the `prefix` or `suffix` position. |
| `progressMode` | `basic` (default), `stage` or `detailed`, with per-client overrides. Disabling markers or leaving the running marker blank hides stages and counts in the sidebar. |
| `stallMinutes` | Global inactivity threshold in minutes. Defaults to 30. Use an integer from 5 to 1440, or `0` to turn reminders off. |
| `protectionMode` | `strict` (default) prioritizes preserving changed names. `smart` gives more weight to client-reported automatic names. `status-only` limits automatic updates to progress. `manual` disables automatic changes. |
| `projectAliases` | Up to 100 shared rules. Each alias must have 1–32 characters and cannot contain a middle dot, line break, slash or backslash. |
| `learnPreferences` | Off by default. Learn from title length and style changes locally. Suggestions require your approval and a settings save. |

When loading a v1 configuration, the tool treats the old defaults of 22 and 28 as 60 and preserves other valid custom values. DeepSeek Harness also enforces a client limit of 80 UTF-8 bytes by default. For example, `⏸️` counts as one grapheme cluster and takes six bytes.

The **keyword + project summary** style puts one recognizable project, product or topic on the left and a short action on the right, as in `Magpie · Configure gemini-4-neon1`. The tool assembles all three title variants locally and skips writing a new title if the model response fails the format check.

Renaming through the tool locks the text by default. Text locks allow progress changes. A full lock freezes both. AI regeneration and batch retitling skip protected names.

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

### Batch preview and rollback

Open **Rules and model → Update outdated titles** to scan all sessions in the selected scope. Scanning, viewing previews and switching clients do not call the model. The scan checks each client's effective settings, including overrides, against the prompt version, language, title style, model ID, total character limit and custom instructions. If only the level of detail or progress marker changed, use `restyle` to reuse cached titles.

For older titles without version information, the tool cross-checks past batch reports, event logs and saved candidates for evidence that it generated the title. It skips manual names, locked, running or offline sessions, titles with insufficient evidence and clients with syncing or auto-renaming disabled.

The batch page shows original names, proposed titles and write results in one table. On the first run, you can confirm a one-step generation and update or generate a preview first. Select existing candidates to apply them without regenerating. Only explicit generation, regeneration and retries of failed items call the model and may incur costs.

You can recover the last preview after leaving the page, refreshing or restarting the console. Upgrading or saving settings never regenerates or applies saved candidates automatically. Select valid candidates and confirm to apply them. If a change to a name, status or rule invalidates a candidate, switch to **Current preview**, confirm regeneration, then select and apply the new result. The console stores previews only on this device in `~/.agent-title-sync/runtime/title-previews.json`, without conversation text or API keys.

`restyle` uses cached candidates without calling the model. `backfill` can regenerate titles and may incur model costs even for previews. `reconcile` checks Codex progress only. The console reports writes, skips and failures separately.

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
| `title_list` | Filter with `agent`, `status` and `query`. Set `duplicates=true` to see only duplicate titles. The `attention` field overrides `status`. Set it to `attention` for all outstanding tasks, or `permission`, `waiting`, `review`, `error` or `stalled` for one category. Use `limit` and `offset` for pagination or `includeInternal` to show subtasks. |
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

## License

[MIT](./LICENSE)
