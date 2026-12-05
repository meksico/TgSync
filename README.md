# TgSync (`v2.2.0`) — Telegram-Only Workspace for Google Antigravity (`agy`)

> **Docs & Delivery:** [SRS.md](SRS.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [WBS.md](WBS.md) · [CHANGELOG.md](CHANGELOG.md) · [GitHub Project Board](https://github.com/users/meksico/projects/8)

Run your **full Google Antigravity (`agy`) engineering workflow exclusively inside Telegram** — no laptop, no SSH, and zero split-brain between terminal and Telegram.

Built on **Google Antigravity's native Agent Client Protocol (`agy acp`)** with **zero external npm dependencies** (pure Node.js 20+ built-ins).

## Why `v2.0.0` (ACP-First)?

- **100% Telegram-Only Permissions (Zero Split-Brain) + Once-Per-Session File Edit Approval:** TgSync acts as the native ACP host client. Every edit, shell command, MCP call, and safety approval routes to Telegram with inline buttons (`✅ Allow`, `🔓 Allow All Edits (This Session)`, `❌ Deny`) + reply-to-card instructions — with **no 300s hook timeout** and zero prompts leaking to an unreachable terminal. Tapping **`🔓 Allow All Edits (This Session)`** silently approves subsequent in-workspace edits for that session while commands, deletions, outside-workspace paths, and sensitive files (`.env`, keys, `.git/config`, `hooks.json`) still prompt.
- **Interactive Next-Action Options (`ask_question`):** Multiple-choice questions and next-action options render as clickable Telegram inline keyboards (single-select instant submit, multi-select checkboxes + Submit, multi-question stepping, and free-text replies) feeding directly back into the **same active session**.
- **True Multi-Turn Session Continuity:** Every chat or Forum Topic stays bound to a persistent ACP `sessionId` (`.state/acp_sessions.json`) that survives daemon restarts via `session/resume`.
- **Signal Over Noise:** Full Markdown-to-Telegram HTML replies with balanced code-fence chunking, paired with a single updating **`⏳ Working…`** compact status line (automatically cleaned up when the reply arrives) — switchable anytime via `/verbose` (`compact` / `quiet` / `verbose`).
- **Full Zero-SSH Session Control & Photos:** Switch workspaces (`/project`), resume past sessions (`/sessions`), switch models/modes/effort (`/model`, `/mode`, `/effort`), abort turns (`/cancel`), send photos directly to Antigravity, and install a reboot-safe `systemd --user` service (`npm run install-service`).

---

## Quick Start

### 1. Configure Bot & Disable Legacy Hooks
```bash
npm run setup
```
Or if `.env` is already configured from `v1.x`, disable legacy hooks for zero split-brain:
```bash
npm run uninstall-hook
```

### 2. Start the ACP-First Telegram Host
```bash
npm run daemon
```

### 3. Install as a Reboot-Safe Background Service (Linux, Zero-SSH)
```bash
npm run install-service
# Optional (recommended so the service starts on boot without an active SSH session):
loginctl enable-linger $USER
```

---

## Telegram Commands

Telegram auto-populates `/` command autocomplete when the daemon starts:

| Command | Action |
| :--- | :--- |
| `/status` | Live ACP engine health, Node/`agy` info, active workspace, session ID, model, mode, verbosity, context window & compact quota summary |
| `/limits` | Live Antigravity model quota informer (Gemini & Claude/GPT 5h + weekly limits, progress bars, reset timers & inline **🔄 Refresh** button; zero LLM tokens spent) |
| `/project [name\|path]` | Interactive workspace picker (scans `TGSYNC_PROJECTS_ROOT`) or direct path switch |
| `/sessions` | List recent `agy` sessions with inline buttons to resume any session in the current chat/topic |
| `/new` | Start a fresh Antigravity session in the current workspace |
| `/cancel` | Abort an in-flight turn and cancel any pending permission cards |
| `/model` | Inline picker for available Antigravity models |
| `/mode` | Inline picker for permission mode (`default` / `accept-edits` / `plan`); selecting `default` or `plan` also revokes an active session file-edit grant |
| `/effort` | Inline picker for thinking effort (`low` / `medium` / `high` / `xhigh`) |
| `/verbose` | Switch tool activity display (`compact` / `quiet` / `verbose`) |
| `/help` | Command reference |

> Any native Antigravity slash command (`/plan`, `/compact`, `/goal`, `/grill-me`, `/boost`, skills) is forwarded straight to `agy acp`.

---

## Configuration (`.env` / `config.local.json`)

| Variable | Default | Description |
| :--- | :---: | :--- |
| `TELEGRAM_BOT_TOKEN` | — | Bot token from [@BotFather](https://t.me/BotFather) |
| `TELEGRAM_CHAT_ID` | — | Authorized private chat or Forum group ID |
| `TELEGRAM_ALLOWED_USER_IDS` | — | Required for groups/forums: comma-separated authorized Telegram User IDs |
| `TGSYNC_ACP_MODE` | `default` | Starting permission mode (`default`, `accept-edits`, `plan`) |
| `TGSYNC_ACP_VERBOSITY` | `compact` | Tool display (`compact`, `quiet`, `verbose`) |
| `TGSYNC_PROJECTS_ROOT` | parent of TgSync | Directory scanned by `/project` |
| `TGSYNC_DEFAULT_WORKSPACE` | TgSync dir | Initial workspace for unbound chats |
| `TGSYNC_ACP_MODEL` | server default | Optional default model ID |
| `TGSYNC_ACP_THOUGHT_LEVEL` | server default | Optional default thinking effort (`low`, `medium`, `high`, `xhigh`) |
| `TGSYNC_AGY_BIN` | `agy` | Path to `agy` CLI executable |
| `TGSYNC_ACP_SANDBOX` | `false` | Pass `--sandbox` to `agy acp` |

---

## CLI Reference

```bash
npm run setup                 # Interactive setup wizard
npm run daemon                # Start ACP-First Telegram host (add -- --legacy for v1 daemon)
npm run status                # Full runtime diagnostics (Node, agy, ACP sessions, service, bot, hooks)
npm run limits                # Live Antigravity model quotas & reset timers (add -- --json for JSON)
npm run install-service       # Install & enable systemd --user background service (Linux)
npm run uninstall-service     # Stop & remove systemd --user service
npm run setup-topics          # Configure a Telegram Forum Group or Bot Threaded Mode
npm run uninstall-hook        # Remove legacy hooks from ~/.gemini/config/hooks.json
npm test                      # Run full unit & integration test suite
```
