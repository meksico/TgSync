# Software Requirements Specification (SRS) — TgSync

- **Project:** TgSync (`meksico/TgSync`)
- **Version:** `1.1.1`
- **Status:** Active (`v1.1.1` Two-Way Control runtime capture hardening)
- **Architecture:** Zero-Daemon Hook-Driven Bridge ([ARCHITECTURE.md](ARCHITECTURE.md))
- **WBS & Delivery Ledger:** [WBS.md](WBS.md) · [GitHub Project Board](https://github.com/users/meksico/projects/8)

---

## 1. Purpose & Scope

**TgSync** bridges **Google Antigravity** (IDE & CLI) with **Telegram** using Antigravity's 6 native lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`). It enables:
1. Remote interactive tool permission confirmations (**Approve**, **Deny**, **Session Grant**, **Ask in IDE**, and **Reply-to-Reject Feedback**).
2. Live full-conversation mirroring (user prompts, agent replies, clarifying questions/answers, compact tool activity, and stop errors).
3. Automatic per-project Telegram Topic isolation (`message_thread_id`) in Forum Supergroups and Threaded Bot DMs.

---

## 2. Functional & Security Requirements (`REQ-*`)

### 2.1 Interactive Confirmation Bridge (`Epic #1`)

| Requirement ID | Specification | WBS Mapping | Status |
| :--- | :--- | :--- | :--- |
| `REQ-CONF-001` | Intercept `PreToolUse` calls in `<20ms` for safe sandboxed workspace operations (`{"decision":"allow"}`) while flagging unsandboxed (`BypassSandbox: true`), daemon (`IsDaemon: true`), destructive shell commands, outside-workspace access, and sensitive files. | `#1`, `#2`, `#3` | Implemented |
| `REQ-CONF-002` | Guarantee strict `protojson`-compatible single-line JSON on `stdout` across all 6 hook events (`{}`, `{"decision":"allow|auto_approve|deny|force_ask"}`, `{"decision":"stop"}`) with `stderr`-only logging and non-destructive `hooks.json` merging + `.bak` backup. | `#1`, `#2`, `#4` | Implemented |
| `REQ-CONF-003` | Coordinate concurrent `PreToolUse` hooks via an atomic file-locked single-leader `getUpdates` poller (`.state/poller.lock`) so parallel confirmations never trigger Telegram HTTP `409 Conflict`. | `#1`, `#5`, `#6` | Implemented |
| `REQ-CONF-004` | Support inline **✅ Approve** (`auto_approve`), **❌ Deny** (`deny`), **🔓 Allow `<prefix>` / `<dir>` (Session)** grants (only when free of shell chaining/subshells/risky binaries), and **🖥 Ask in IDE** (`allow` / `force_ask`). | `#1`, `#5`, `#6` | Implemented |
| `REQ-CONF-005` | Support replying directly to any confirmation card in Telegram with text instructions to deny and feed rejection guidance back to the agent (or approve with `y/yes/ok/approve/allow/proceed`). | `#1`, `#5`, `#7` | Implemented |

### 2.2 Live Conversation Mirroring (`Epic #2 / Feature #9`)

| Requirement ID | Specification | WBS Mapping | Status |
| :--- | :--- | :--- | :--- |
| `REQ-STREAM-001` | Mirror Antigravity session start, user prompts, agent replies, `ask_question` prompts + `A<n>:` answers, optional `thinking` blocks, and `Stop` errors across all 6 lifecycle hooks. | `#8`, `#9`, `#10`, `#11` | Implemented |
| `REQ-STREAM-002` | Convert Markdown to Telegram-safe HTML (`<b>`, `<i>`, `<s>`, `<code>`, `<pre>`, `<a href="https://...">`, converting `file://` links to `<code>`) and split long messages with balanced code fences under Telegram's 4096-char limit. | `#8`, `#9`, `#10` | Implemented |
| `REQ-STREAM-003` | Retry Telegram HTTP `429` with `retry_after` backoff and fall back to plain text on `can't parse entities` HTTP `400` errors; never block the agent loop if Telegram is unreachable. | `#8`, `#9`, `#10` | Implemented |
| `REQ-STREAM-004` | Maintain per-conversation file-locked cursors (`.state/cursors/<id>.json`), deduplicate `PreInvocation` `lastUserInput` against `USER_INPUT`, resolve `truncated_fields` via `transcript_full.jsonl`, and stop before `RUNNING` steps. | `#8`, `#9`, `#11` | Implemented |
| `REQ-STREAM-005` | Support `stream.backfillOnAttach` (`"latest_turn"` default, `"none"`, `"full"`) on first attach to an already-running conversation to prevent history flooding. | `#8`, `#9`, `#11` | Implemented |
| `REQ-STREAM-006` | Filter `PostToolUse` updates via `stream.toolUpdates` (`"summary"`, `"all"`, `"errors_only"`, `"off"`) and deliver tool updates silently (`disable_notification: true`) unless errored. | `#8`, `#9`, `#11` | Implemented |

### 2.3 Multi-Project Topic Routing & CLI Setup (`Epic #2 / Feature #12`)

| Requirement ID | Specification | WBS Mapping | Status |
| :--- | :--- | :--- | :--- |
| `REQ-ROUTING-001` | Support `routing.mode: "auto_topics"` (default) to automatically create one color-coded Telegram Topic (`createForumTopic`) per workspace under an atomic `.state/topics.lock` and cache in `.state/topics.json`. | `#8`, `#12`, `#13` | Implemented |
| `REQ-ROUTING-002` | Support manual `routing.projects` overrides matching exact canonical path, basename, case-insensitive basename, or `"*"` wildcard for custom `chatId` and/or `messageThreadId`. | `#8`, `#12`, `#13` | Implemented |
| `REQ-ROUTING-003` | Automatically recover from deleted/closed topics (`message thread not found`, `TOPIC_DELETED`, `TOPIC_CLOSED`) and cache non-forum fallback state (`unsupportedChats`) for 5 minutes. | `#8`, `#12`, `#13` | Implemented |
| `REQ-ROUTING-004` | Track `pending.chatId` and `pending.messageThreadId` per confirmation request in `broker.mjs` so multi-chat approvals and edits target the exact originating chat. | `#8`, `#12`, `#13` | Implemented |
| `REQ-SETUP-001` | Provide interactive CLI commands (`setup`, `setup-topics`, `topics`, `install`, `uninstall`, `status`, `simulate`, `simulate-stream`, `allowlist`). | `#8`, `#12`, `#14` | Implemented |
| `REQ-SETUP-002` | Share `.state/poller.lock`, `.state/offset.json`, and `.state/last_chat_event.json` between `broker.mjs` and `autoDetectChatId`, supporting `my_chat_member` updates and manual Chat ID fallback on `409 Conflict`. | `#5`, `#7`, `#14` | Implemented |

### 2.4 Security & Secret Hygiene

| Requirement ID | Specification | WBS Mapping | Status |
| :--- | :--- | :--- | :--- |
| `REQ-SEC-001` | Never commit `.env`, `.state/`, or `config.local.json`; enforce `0o600`/`0o700` local file permissions and block agent reads/writes to TgSync credentials/state via `force_ask`. | `#1`, `#2`, `#3` | Implemented |
| `REQ-SEC-002` | Validate incoming Telegram callbacks and text replies against `TELEGRAM_ALLOWED_USER_IDS` (auto-configured to owner User ID when linking a group/supergroup) and `pending.chatId`. | `#1`, `#5`, `#6`, `#14` | Implemented |
| `REQ-SEC-003` | Allow read-only access to Antigravity built-in skills (`~/.gemini/antigravity/builtin`) while keeping outside-workspace writes/edits gated. | `#1`, `#2`, `#3` | Implemented |

### 2.5 Two-Way Telegram Control (`Epic #15`)

| Requirement ID | Specification | WBS Mapping | Status |
| :--- | :--- | :--- | :--- |
| `REQ-TWOWAY-001` | Optional local Telegram listener daemon (`npm run daemon`) sharing `.state/poller.lock` with `PreToolUse` hooks to route authorized Telegram Topic/chat prompts into Antigravity's loopback `ConversationService` (`CreateConversation`) using captured runtime context (`.state/runtime.json`). | `#15`, `#16`, `#17` | Implemented |
| `REQ-TWOWAY-003` | Capture loopback Antigravity LS credentials (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_PROJECT_ID`) from agent shell environments via `npm run capture-runtime` and automatically on `npm run daemon` startup (since hook subprocesses do not receive LS credentials), backfilling workspace `projectId` mappings and exposing live daemon PID + LS reachability in `npm run status`. | `#15`, `#16`, `#17` | Implemented |
| `REQ-TWOWAY-002` | Support Telegram slash commands (`/status`, `/new`, `/cancel`) and optional local voice-note transcription per project Topic. | `#15`, `#16`, `#18` | Planned (`v1.1.0`) |

---

## 3. Revision History

| Version | Date | Author | Summary |
| :--- | :--- | :--- | :--- |
| `1.1.1` | `2026-11-30` | `meksico` | Fixed `REQ-TWOWAY-003` runtime capture: added `npm run capture-runtime`, automatic env capture on daemon startup, workspace `projectId` backfilling/inheritance in `src/runtime.mjs`, and live daemon PID + LS reachability diagnostics in `npm run status`. |
| `1.1.0` | `2026-11-30` | `meksico` | Implemented `REQ-TWOWAY-001` (`#17`): cooperative two-way Telegram daemon (`src/daemon.mjs`), runtime registry (`src/runtime.mjs`), and loopback `ConversationService` client (`src/antigravity.mjs`). |
| `1.0.0` | `2026-11-30` | `meksico` | Baseline SRS created covering shipped `v1.0.0` confirmation bridge, 6-hook conversation mirroring, per-project Topic routing, and planned `v1.1.0` two-way control (`#1`–`#18`). |
