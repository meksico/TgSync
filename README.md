# TgSync — Antigravity Conversation Mirror & Confirmation Bridge in Telegram

> **Docs & Delivery:** [SRS.md](SRS.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [WBS.md](WBS.md) · [CHANGELOG.md](CHANGELOG.md) · [GitHub Project Board](https://github.com/users/meksico/projects/8)

Stream your **Google Antigravity** conversation live to Telegram — user prompts, agent replies, clarifying questions, compact tool updates, errors, and interactive **Approve / Deny** confirmation cards — using Antigravity's native lifecycle hooks (`~/.gemini/config/hooks.json`).

- **Zero background daemon:** Runs on-demand via Antigravity's 6 native lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`).
- **Zero npm dependencies:** Built purely on Node.js 20+ built-ins (`fetch`, `node:fs`, `node:crypto`).
- **Full conversation mirroring:**
  - 🚀 **Session start** banner with workspace, session ID, and model name.
  - 👤 **Your prompts** and 🤖 **Agent replies** formatted in Telegram-safe HTML with balanced Markdown code-block chunking (`<= 4096` chars) and full-content fallback (`transcript_full.jsonl`).
  - ❓ **Clarifying questions & answers** (`ask_question` prompts and selected answers).
  - 🔧 **Compact tool updates** (silent notifications by default so your phone only buzzes on confirmations, questions, agent replies, and errors).
- **Parallel-safe interactive confirmations:** File-locked leader election prevents Telegram `409 Conflict` errors when parallel tool calls trigger confirmations simultaneously:
  - **✅ Approve** — Immediately approves the action (`{"decision": "auto_approve"}`).
  - **🔓 Allow `<prefix>` (Session)** — Whitelists a clean command prefix or folder for the remainder of the conversation.
  - **❌ Deny** — Blocks execution (`{"decision": "deny"}`).
  - **💬 Reply with instructions** — Reply to any confirmation card in Telegram with custom text to block the call and feed your feedback back into Antigravity.
  - **🖥 Ask in IDE** — Defers the prompt back to Antigravity's desktop UI.

---

## Quick Start

### 1. Create a Telegram Bot
1. Message [@BotFather](https://t.me/BotFather) on Telegram and send `/newbot`.
2. Copy the **HTTP API Token**.

### 2. Run the Interactive Setup Wizard
```bash
npm run setup
```
The wizard will:
1. Verify your Bot Token.
2. Automatically detect your **Chat ID** when you send `/start` to your bot.
3. Install all 6 lifecycle hooks globally into `~/.gemini/config/hooks.json` (preserving any existing hooks).
4. Send a live interactive test confirmation card to Telegram.

> **Important:** Restart Antigravity after installing or updating `~/.gemini/config/hooks.json` so the runtime reloads hooks.

---

## Separating Projects into Telegram Topics

Telegram Channels are broadcast-only and do not support topic threads. Instead, TgSync separates each project/workspace into its own **Telegram Topic (`message_thread_id`)** automatically (`routing.mode: "auto_topics"`):

### Option A: Private Telegram Forum Group (Recommended)
1. Create a new private Telegram Group (just you and your bot).
2. Open **Group Info → Edit → Topics** and turn **Topics** on.
3. Add your bot as an **Administrator** with the **Manage Topics** permission.
4. Run:
   ```bash
   npm run setup-topics
   ```
   Send `/start` inside the group when prompted. TgSync updates `TELEGRAM_CHAT_ID`, locks button approvals to your `TELEGRAM_ALLOWED_USER_IDS`, and automatically creates a color-coded Topic for each workspace (`TgSync`, `BackendAPI`, etc.).

### Option B: 1-on-1 Bot DM Threaded Mode
1. Open [@BotFather](https://t.me/BotFather) → `/mybots` → select your bot → **Bot Settings** → enable **Threaded Mode**.
2. Keep your existing `TELEGRAM_CHAT_ID`; TgSync will create separate topics inside your private bot chat.

### Option C: Manual Per-Project Routing (`config.local.json`)
Override specific workspaces (matched by full path, folder name, or `"*"` wildcard) to target custom chats or pre-created topic IDs:
```json
{
  "routing": {
    "mode": "auto_topics",
    "projects": {
      "/Users/me/work/api": { "chatId": "-1001234567890", "messageThreadId": 42 },
      "TgSync": { "messageThreadId": 15 }
    }
  }
}
```
Set `"mode": "single"` (or `TGSYNC_ROUTING_MODE=single`) to disable auto-topic creation and keep everything in one flat chat.

---

## Two-Way Telegram Daemon (`npm run daemon`)

Want to start new Antigravity tasks directly from your phone while away from your desk? Run:

```bash
npm run daemon
```

- Shares `.state/poller.lock` with `PreToolUse` confirmation hooks (no `409 Conflict`).
- Processes any pending `[✅ Approve]` / `[❌ Deny]` confirmation buttons or card replies first, then routes new Telegram Topic messages to `ConversationService.CreateConversation` on loopback `ANTIGRAVITY_LS_ADDRESS` for that workspace.
- **Security:** Group/Forum prompts are only accepted from `TELEGRAM_ALLOWED_USER_IDS` (automatically locked to your user ID during `npm run setup-topics`). Because Antigravity injects `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, and `ANTIGRAVITY_PROJECT_ID` into agent shells rather than lifecycle hooks, either start `npm run daemon` from an Antigravity shell or run `npm run capture-runtime` inside Antigravity once so `.state/runtime.json` stores the loopback endpoint and project ID.

---

## Streaming & Confirmation Configuration

Configured in `config.default.json` (override locally in `config.local.json` or `.env` without touching git):

### Stream Settings (`stream`)

| Setting | Default | Description |
| :--- | :---: | :--- |
| `enabled` | `true` | Master toggle for conversation mirroring (`TGSYNC_STREAM_ENABLED`) |
| `backfillOnAttach` | `"latest_turn"` | First attach to an existing chat: `"latest_turn"`, `"none"`, or `"full"` |
| `sessionStart` | `true` | Send a banner when a new Antigravity session begins |
| `userMessages` | `true` | Mirror your prompts sent to Antigravity |
| `agentMessages` | `true` | Mirror Antigravity's text responses (rich HTML + auto-chunked) |
| `agentQuestions` | `true` | Mirror `ask_question` prompts and your selected answers |
| `includeThinking` | `false` | Mirror model thinking blocks silently |
| `toolUpdates` | `"summary"` | Tool activity mode: `"summary"`, `"all"`, `"errors_only"`, or `"off"` (`TGSYNC_STREAM_TOOL_UPDATES`) |
| `stopErrors` | `true` | Alert immediately if a turn terminates with an error |
| `disableNotificationForTools` | `true` | Send tool updates silently without buzzing your phone |

### Confirmation Triggers (`triggers`)

| Trigger | Default | Description |
| :--- | :---: | :--- |
| `unsandboxedCommands` | `true` | Any `run_command` with `BypassSandbox: true` (network/port/host access) |
| `daemonCommands` | `true` | Long-running background daemons (`IsDaemon: true`) |
| `riskyCommands` | `true` | `rm -rf`, `sudo`, `git reset --hard`, `git push --force`, `curl \| sh`, `chmod -R`, `npm publish`, `kubectl delete`, etc. |
| `outsideWorkspaceCommands` | `true` | Shell commands referencing paths outside workspace, `/tmp`, or Antigravity's `brain/` dir |
| `outsideWorkspaceFiles` | `true` | Writing, editing, or deleting files outside the active workspace |
| `outsideWorkspaceReads` | `true` | Reading/searching files outside the active workspace (excluding built-in skills) |
| `sensitiveFiles` | `true` | Accessing `.env`, private keys (`*.pem`, `*.key`, `id_rsa`), `hooks.json`, or TgSync's `.env` |
| `fileDeletions` | `true` | Explicit `delete_file` / `remove_file` calls |
| `artifactFeedbackRequests` | `false` | Plans/artifacts created with `RequestFeedback: true` |

---

## CLI Reference

```bash
npm run setup                 # Interactive setup wizard
npm run status                # Inspect .env, bot connection, streaming config, hooks, and grants
npm run simulate              # Send a simulated confirmation card to Telegram
npm run simulate-stream       # Simulate full SessionStart -> PreInvocation -> PostToolUse -> Stop stream
npm run setup-topics          # Guided setup for a Telegram Forum Group or Bot Threaded Mode
npm run topics                # List active project-to-topic mappings (add `clear` to reset cache)
npm run daemon                # Run cooperative two-way Telegram daemon (Topic prompts -> Antigravity)
npm run capture-runtime       # Capture Antigravity LS address, token & project ID into .state/runtime.json
npm run install-hook          # Install all 6 lifecycle hooks globally (~/.gemini/config/hooks.json)
npm run install-workspace     # Install all 6 lifecycle hooks in current workspace (.agents/hooks.json)
npm run uninstall-hook        # Remove TgSync from global ~/.gemini/config/hooks.json
npm run allowlist             # Inspect active session & permanent grants
npm run allowlist -- --clear  # Clear saved grants
npm test                      # Run unit & concurrency test suite
```
