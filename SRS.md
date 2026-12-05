# Software Requirements Specification (SRS) — TgSync

- **Project:** TgSync (`meksico/TgSync`)
- **Version:** `2.2.0`
- **Status:** Active (`v2.2.0` ACP-First Telegram-Only Engine + Once-Per-Session File Edit Approval)
- **Architecture:** ACP-First Native Client Daemon ([ARCHITECTURE.md](ARCHITECTURE.md))
- **WBS & Delivery Ledger:** [WBS.md](WBS.md) · [GitHub Project Board](https://github.com/users/meksico/projects/8)

---

## 1. Purpose & Scope

**TgSync** turns **Telegram** into a complete, self-sufficient, zero-SSH workspace for **Google Antigravity (`agy`)**.

In `v2.0.0`, TgSync runs as a native **Agent Client Protocol (`agy acp`)** host daemon (`npm run daemon` / `systemd --user` service) so **100% of agent responses, tool permissions, interactive next-action options (`ask_question`), and session lifecycle controls happen exclusively inside Telegram** — with zero terminal/IDE split-brain and zero reliance on SSH or an open laptop.

Legacy lifecycle hooks (`src/hook.mjs`) are disabled by default to guarantee zero split-brain and guarded with `TGSYNC_ACP_MANAGED=1` so they never double-gate ACP-managed sessions.

---

## 2. Functional & Security Requirements (`REQ-*`)

### 2.1 ACP-First Native Engine & Multi-Turn Sessions (`v2.0.0`)

| Requirement ID | Specification | WBS Mapping | Status |
| :--- | :--- | :--- | :--- |
| `REQ-ACP-001` | Spawn and supervise `agy acp` over newline-delimited JSON-RPC 2.0 stdio (`src/acp-client.mjs`) with `TGSYNC_ACP_MANAGED=1`, automatic crash recovery/respawn, and full diagnostic error/stderr capture (`RULE-DIAG`). | `#19`, `#20` | Implemented |
| `REQ-ACP-002` | Maintain persistent multi-turn ACP sessions (`session/new`, `session/prompt`, `session/resume`, `session/list`, `session/cancel`, `session/close`) mapped per Telegram chat/topic in `.state/acp_sessions.json` (`src/session-store.mjs`) so every follow-up Telegram message continues the active conversation with full memory. | `#19`, `#20` | Implemented |
| `REQ-ACP-003` | Route 100% of `session/request_permission` requests to Telegram inline keyboards rendered directly from ACP's `options` (`allow_once`, `allow_always`, `reject_once`, etc.) with unlimited mobile wait time (no 300s hook timeout), reply-to-card feedback guidance, and clean cancellation on `/cancel`. | `#19`, `#21` | Implemented |
| `REQ-ACP-004` | Detect structured `ask_question` tool calls in ACP `session/update` streams and render interactive Telegram inline option pickers supporting single-select (instant submit), multi-select (toggle + Submit), multi-question stepping, and free-text replies — feeding answers directly back into the same active `sessionId`. | `#19`, `#21` | Implemented |
| `REQ-ACP-005` | Deliver signal-first streaming UX: full Markdown-to-Telegram HTML agent replies + balanced code-fence chunking, paired with a default **Compact Live Status** (`"compact"`) single updating `"Working…"` message (throttled edits showing tool counters & current action) plus switchable `"quiet"` (errors/decisions only) and `"verbose"` modes via `/verbose`. | `#19`, `#21` | Implemented |
| `REQ-ACP-006` | Provide full zero-SSH Telegram session control commands (`/help`, `/status`, `/limits`, `/project`, `/sessions`, `/new`, `/cancel`, `/model`, `/mode`, `/effort`, `/verbose`), register bot command autocomplete (`setMyCommands`), forward native Antigravity slash commands (`/plan`, `/compact`, `/goal`, etc.) directly to ACP, and support Telegram photo prompts (`promptCapabilities.image`). | `#19`, `#22` | Implemented |
| `REQ-ACP-007` | Default new ACP sessions to `mode: "default"` (ask before edits and commands in Telegram), switchable live via `/mode` (`default`, `accept-edits`, `plan`), and expose a `systemd --user` service installer (`npm run install-service` / `uninstall-service`) for reboot-safe zero-SSH operation (`src/service.mjs`). | `#19`, `#22` | Implemented |
| `REQ-ACP-008` | Provide a zero-token live Antigravity quota & limits informer (`src/limits.mjs`) via the official `agy --settings statusLine` JSON hook (never modifying user `settings.json`), grouped into **Gemini Models** (`gemini-weekly`, `gemini-5h`) and **Claude and GPT models** (`3p-weekly`, `3p-5h`) with remaining percentages, visual progress bars, and reset countdowns. Expose via Telegram `/limits` with an inline **🔄 Refresh** button, a compact quota summary line in `/status`, and CLI `npm run limits` (`--json` supported). | `#19` | Implemented |
| `REQ-ACP-009` | Provide mobile-first **once-per-session workspace file-edit approval** directly on Telegram `session/request_permission` cards (`src/acp-daemon.mjs`, `src/policy.mjs`, `src/telegram.mjs`, `src/session-store.mjs`): append a **`🔓 Allow All Edits (This Session)`** inline button on eligible in-workspace file-edit cards (`edit_file`, `write_file`, etc.), auto-approve subsequent eligible in-workspace edits for that exact `sessionId` (persisted via `editGrantSessionId` across daemon restarts and automatically cleared on `/new`, `/project`, or session switches), while strictly enforcing fail-closed guardrails so shell commands, file deletions, outside-workspace paths, TgSync secrets, and sensitive files (`.env`, keys, `.git/config`, `hooks.json`) always prompt and never offer the session-edit button. Surface grant state in `/status` and allow instant revocation via `/mode default` or `/mode plan`. | `#21` | Implemented |

### 2.2 Security & Secret Hygiene

| Requirement ID | Specification | WBS Mapping | Status |
| :--- | :--- | :--- | :--- |
| `REQ-SEC-001` | Never commit `.env`, `.state/`, or `config.local.json`; enforce `0o600`/`0o700` local file permissions. | `#1`, `#2`, `#3` | Implemented |
| `REQ-SEC-002` | Strictly validate all incoming Telegram messages, commands, and inline button callbacks against `TELEGRAM_ALLOWED_USER_IDS` (mandatory for groups/supergroups) and authorized chat IDs. | `#1`, `#5`, `#6`, `#14`, `#21` | Implemented |
| `REQ-SEC-003` | Prevent legacy `hooks.json` split-brain by no-oping `src/hook.mjs` whenever `TGSYNC_ACP_MANAGED=1`, uninstalling global hooks in ACP-first setup, and supporting both `~/.gemini/antigravity` and `~/.gemini/antigravity-cli` paths in `src/policy.mjs`. | `#1`, `#2`, `#3`, `#20` | Implemented |

### 2.3 Shared Transport, Formatting & Topic Routing (Retained from `v1.x`)

| Requirement ID | Specification | WBS Mapping | Status |
| :--- | :--- | :--- | :--- |
| `REQ-STREAM-002` | Convert Markdown to Telegram-safe HTML (`<b>`, `<i>`, `<s>`, `<code>`, `<pre>`, `<a href="https://...">`, converting `file://` links to `<code>`) and split long messages with balanced code fences under Telegram's 4096-char limit. | `#8`, `#9`, `#10` | Implemented |
| `REQ-STREAM-003` | Retry Telegram HTTP `429` with `retry_after` backoff and fall back to plain text on `can't parse entities` HTTP `400` errors. | `#8`, `#9`, `#10` | Implemented |
| `REQ-ROUTING-001` | Support per-Topic (`message_thread_id`) session isolation in Forum Supergroups and Threaded Bot DMs as well as single-chat `/project` workspace switching. | `#8`, `#12`, `#13`, `#20` | Implemented |
| `REQ-SETUP-001` | Provide interactive CLI commands (`setup`, `status`, `daemon`, `install-service`, `uninstall-service`, `topics`, `setup-topics`, `uninstall-hook`). | `#8`, `#12`, `#14`, `#22` | Implemented |

### 2.4 Legacy Hook Bridge & `ConversationService` (Deprecated in `v2.0.0`)

| Requirement ID | Specification | WBS Mapping | Status |
| :--- | :--- | :--- | :--- |
| `REQ-CONF-001..005` | Legacy `PreToolUse` hook confirmation bridge (`src/hook.mjs`, `src/policy.mjs`, `src/broker.mjs`). Retained for optional legacy CLI use; disabled by default in `v2.0.0`. | `#1`–`#7` | Deprecated |
| `REQ-STREAM-001,004..006` | Legacy 6-hook transcript polling (`src/transcript.mjs`). Superseded by real-time ACP `session/update` streaming (`REQ-ACP-005`). | `#8`–`#11` | Deprecated |
| `REQ-TWOWAY-001,003` | Legacy `ConversationService` stateless prompt injection (`src/antigravity.mjs`, `src/runtime.mjs`). Superseded by native multi-turn ACP engine (`REQ-ACP-001..007`). | `#15`–`#17` | Deprecated |

---

## 3. Revision History

| Version | Date | Author | Summary |
| :--- | :--- | :--- | :--- |
| `2.2.0` | `2026-12-05` | `meksico` | Added `REQ-ACP-009` (`#21`): mobile-first once-per-session workspace file-edit approval button (`🔓 Allow All Edits (This Session)`) on Telegram ACP permission cards, session-scoped auto-approval persisted per `sessionId` across restarts and reset on `/new`/`/project`, strict fail-closed guardrails for commands/deletions/outside-workspace/sensitive files, `/status` indicator, and instant revocation via `/mode default` / `/mode plan`. |
| `2.1.0` | `2026-12-02` | `meksico` | Added `REQ-ACP-008` (`#19`): live Antigravity quota & limits informer (`src/limits.mjs`) via official `agy --settings statusLine` JSON hook, native zero-token Telegram `/limits` command with inline **🔄 Refresh** button, compact quota summary line in `/status`, and CLI `npm run limits` (`--json`). |
| `2.0.0` | `2026-12-01` | `meksico` | Major architectural upgrade to **ACP-First Engine (`agy acp`)**: added `REQ-ACP-001..007` for zero-SSH Telegram-only full session lifecycle, 100% Telegram permissions (`session/request_permission`), interactive `ask_question` option buttons, compact live status streaming, full Telegram commands, photo prompts, and `systemd --user` service management. Deprecated legacy hook + `ConversationService` split-brain architecture. |
| `1.1.1` | `2026-11-30` | `meksico` | Fixed `REQ-TWOWAY-003` runtime capture (`npm run capture-runtime`, daemon startup env capture, `projectId` backfill, live status diagnostics). |
| `1.1.0` | `2026-11-30` | `meksico` | Implemented `REQ-TWOWAY-001` (`#17`): cooperative two-way Telegram daemon (`src/daemon.mjs`), runtime registry (`src/runtime.mjs`), and loopback `ConversationService` client (`src/antigravity.mjs`). |
| `1.0.0` | `2026-11-30` | `meksico` | Baseline SRS covering shipped `v1.0.0` confirmation bridge, 6-hook conversation mirroring, and per-project Topic routing (`#1`–`#18`). |
