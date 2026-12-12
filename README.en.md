<div align="center">

# Agent Title Sync

**Zero-dependency, cross-platform native-language session titles & live lifecycle status (`⏳ / ⏸️ / ✅ / ❌`) for all your local AI Coding Agents — Hooks + MCP + On-Demand Web Console**

[![Node.js >= 22.5](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-0ea5e9)](#key-features)
[![Agents 8+ Built-in](https://img.shields.io/badge/Agents-8%2B%20Built--in%20%7C%2015%2B%20Compatible-8b5cf6)](#supported-agents-matrix)
[![MCP Ready](https://img.shields.io/badge/MCP-8%20Tools-10b981)](#mcp-integration-8-tools)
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

**Agent Title Sync** combines lifecycle hooks and native plugins with a conversation summarizer, a standard MCP server (8 tools), and an on-demand Web Console. Each client controls when its sidebar refreshes.

---

## Architecture

<p align="center">
  <img src="./assets/architecture.svg" width="100%" alt="Agent Title Sync Architecture" />
</p>

### Key Features

- **Live Lifecycle Status Prefixes**: Automatically flips between `⏳` Running, `⏸️` Waiting for input/approval, `✅` Completed, and `❌` Error/Interrupted (switchable to bracket labels anytime).
- **Decoupled Global Topic vs. Latest Turn State (`keepTitle`)**: Summarizes from the **full conversation arc** (`[Turn 1 Root Goal] + [Sampled Middle Turns] + [Latest Prompt]`). Side questions only update the status icon without drifting the main title.
- **Manual rename protection**. Before writing, the tool checks the live title again. It preserves external edits and names of uncertain origin, including short names, long text, punctuation and symbols. When a client omits the source, some native auto-generated names may also be protected.
- **Zero npm Dependencies & Cross-Platform**: Built solely on Node.js `>= 22.5` standard library (`node:sqlite`, native `zlib.zstd`, `fetch`, `http`) for **macOS, Linux, and Windows**.
- **Surgical Hook Installation**: Only adds/removes entries tagged `agent-title-sync`. Never touches pre-existing hooks (such as Pebrel, Orca, RTK, or `mcpServers`), automatically backs up original configs, and uninstalls cleanly.
- **Batch Historical Backfill + Snapshot Rollback**: Preview (`dry-run`) and concurrently clean up hundreds of legacy sessions while skipping empty drafts/subagents, with automatic pre-write snapshots and one-command restore.
- **Multi-Language Support**: Configurable output language (`zh-CN`, `ja`, `ko`, `en`) using any OpenAI-compatible fast model (Ollama, LM Studio, Magpie, DeepSeek, Gemini Flash, Claude Haiku, GPT-4o-mini).

---

## Supported Agents Matrix

### Built-In Out-of-the-Box Adapters (8 Major Local Agents)

| Agent | Integration Point | Trigger Events | Native Write Target |
| :--- | :--- | :--- | :--- |
| **Claude Code** (CLI / Desktop / VS Code) | `~/.claude/settings.json` Hooks | `UserPromptSubmit`, `PermissionRequest`, `Stop`, `StopFailure` | `hookSpecificOutput.sessionTitle` + JSONL `custom-title` |
| **OpenAI Codex** (CLI / Desktop / IDE) | `~/.codex/hooks.json` Hooks | `UserPromptSubmit`, `PermissionRequest`, `Stop`, `Interrupt` | Dual-write `session_index.jsonl` + `state_5.sqlite` (`threads.name`) |
| **Google Antigravity** (Desktop / IDE / `agy`) | `~/.gemini/config/hooks.json` | `PreInvocation` (`invocationNum==0`), `Stop` | Official local RPC `ConversationService/UpdateConversation` (instant live UI) |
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

### Codex Desktop sidebar

Codex hooks publish the status before returning. During the first turn they briefly recheck for a native overwrite that exactly echoes the opening prompt. Other unexpected names are protected. If you intentionally rename a new session to the exact opening prompt, lock it explicitly to avoid ambiguity.

Desktop can cache names after the underlying files change. Enable `agents.codex.desktopSync` in the Web Console to request a sidebar refresh (off by default). `UserPromptSubmit` adds a short `additionalContext` hint asking the current Desktop session to call `agent-titles.title_list` at the start and before its final reply. After checking the turn ID and live name, it can use `codex_app.set_thread_title` to show the result. This adds up to four tool calls per turn. The hint contains no title or conversation text. A session needs the updated MCP server and Desktop tools. If tools are unavailable, the assistant skips the hint, or the name has changed, the sidebar may lag until it refreshes. Check persisted titles with `agent-title-sync list --agent codex`.

### Batch Backfill & Rollback

Regeneration, batch backfill and rollback skip protected names. To allow automated changes again, unlock a session in the Web Console or run `agent-title-sync lock codex <sessionId> false`. `--include-locked` cannot bypass this protection.

```bash
# Preview before modifying anything
node --no-warnings ./bin/agent-title-sync.mjs backfill --limit 15

# Apply across all sessions (automatically saves a pre-write backup snapshot)
node --no-warnings ./bin/agent-title-sync.mjs backfill --all --apply

# One-command restore if needed
node --no-warnings ./bin/agent-title-sync.mjs restore ~/.agent-title-sync/backups/titles-snapshot-<ts>.json
```

---

## MCP Integration (8 Tools)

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

Available tools: `title_status`, `title_list`, `title_rename`, `title_lock`, `title_config`, `title_hooks`, `title_backfill`, `title_open_ui`.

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
