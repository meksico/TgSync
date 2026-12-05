# Changelog

All notable changes to **TgSync** are documented in this file following [Semantic Versioning](https://semver.org/).

## [Unreleased]

- Optional voice-note transcription (`#18`) inside ACP sessions.

## [2.2.0] — 2026-12-05

### Added
- **Once-Per-Session Workspace File Edit Approval (`REQ-ACP-009`, `#21`):**
  - Added an inline **`🔓 Allow All Edits (This Session)`** button (`ap:<reqId>:session_edits`) directly on eligible in-workspace file-edit permission cards in Telegram (`src/telegram.mjs`, `src/acp-daemon.mjs`).
  - Added fail-closed `evaluateSessionEditEligibility` guardrails (`src/policy.mjs`) ensuring shell commands, file deletions (`delete_file`), outside-workspace paths, TgSync secrets, and sensitive files (`.env`, keys, `.git/config`, `hooks.json`) always prompt and never offer or use the session edit grant.
  - Auto-approves subsequent in-workspace file edits silently for the granted `sessionId` (and sweeps any concurrently queued eligible edit cards in that session), persists `editGrantSessionId` in `.state/acp_sessions.json` across daemon restarts (`src/session-store.mjs`), and automatically resets on `/new`, `/project`, or session switches.
  - Displays `(🔓 edits unlocked this session)` in `/status` and supports instant revocation via `/mode default` or `/mode plan`.
  - Added full unit & integration test coverage in `test/acp-daemon.test.mjs` (`49/49` tests passing).

## [2.1.0] — 2026-12-02

### Added
- **Live Antigravity Quotas & Limits Informer (`REQ-ACP-008`, `#19`):**
  - Added `src/limits.mjs` probing live Antigravity quotas via the official ephemeral `agy --settings statusLine` JSON hook inside a temporary PTY (zero modification of user `settings.json`, zero LLM tokens spent, single-flight deduplication, and 30s short-lived caching).
  - Added native Telegram `/limits` command (registered in `setMyCommands` autocomplete) displaying grouped **Gemini Models** (`gemini-weekly`, `gemini-5h`) and **Claude and GPT models** (`3p-weekly`, `3p-5h`) remaining percentages, visual progress bars, reset countdowns, and an inline **🔄 Refresh** button (`ac:limits:refresh`).
  - Added a compact live quota summary line to Telegram `/status`.
  - Added CLI command `npm run limits` (`--json` supported) in `bin/tgsync.mjs`.
  - Added unit tests in `test/limits.test.mjs` and expanded `test/acp-daemon.test.mjs` (`47/47` passing).

## [2.0.0] — 2026-12-01

### Breaking / Major Architecture
- **ACP-First Telegram-Only Engine (`REQ-ACP-001..007`):**
  - Replaced the split-brain lifecycle-hook + stateless `ConversationService` flow with a native **Agent Client Protocol (`agy acp`)** host daemon (`src/acp-client.mjs`, `src/acp-daemon.mjs`, `src/session-store.mjs`).
  - **100% Telegram-Only Permissions:** Routes all `session/request_permission` requests to Telegram inline keyboards with unlimited wait time and reply-to-card feedback guidance.
  - **Interactive Next-Action Options (`ask_question`):** Renders clickable Telegram inline pickers (single-select, multi-select checkboxes + Submit, multi-question stepping, and free-text answers) submitting directly into the same active `sessionId`.
  - **True Multi-Turn Continuity:** Persists per-chat/topic `sessionId` & workspace bindings in `.state/acp_sessions.json` with automatic `session/resume` across daemon restarts.
  - **Signal-First Streaming UX:** Full Markdown-to-Telegram HTML agent replies paired with a single live-edited `⏳ Working…` compact status line (switchable via `/verbose` between `compact`, `quiet`, and `verbose`).
  - **Full Zero-SSH Controls & Photos:** Added `/status`, `/project`, `/sessions`, `/new`, `/cancel`, `/model`, `/mode`, `/effort`, `/verbose`, `/help`, Telegram `setMyCommands` autocomplete, native Antigravity slash-command passthrough, and photo prompt uploads.
  - **Reboot-Safe Service Installer:** Added `src/service.mjs` (`npm run install-service` / `uninstall-service`) for Linux `systemd --user`.
  - **Zero Split-Brain Guard (`REQ-SEC-003`):** Added `TGSYNC_ACP_MANAGED=1` immediate no-op guard in `src/hook.mjs` and fixed `.gemini/antigravity-cli` path rules in `src/policy.mjs`.

## [1.1.1] — 2026-11-30

### Fixed
- **Antigravity LS Runtime Capture (`REQ-TWOWAY-003`):**
  - Added `npm run capture-runtime` (`bin/tgsync.mjs`) and automatic environment capture on `npm run daemon` startup so `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, and `ANTIGRAVITY_PROJECT_ID` are persisted from agent shell environments (since Antigravity hook subprocesses do not receive LS credentials).
  - Added `workspaceProjects` and `defaultProjectId` backfilling/inheritance in `src/runtime.mjs` so hook-recorded chat/topic mappings automatically inherit captured `projectId` values.
  - Added live two-way daemon PID tracking (`.state/daemon.pid`) and Antigravity LS reachability verification in `npm run status`.

## [1.1.0] — 2026-11-30

### Added
- **Two-Way Telegram Daemon (`#17`, `REQ-TWOWAY-001`):**
  - Cooperative Telegram listener (`npm run daemon`, `src/daemon.mjs`) sharing `.state/poller.lock` with `PreToolUse` confirmation hooks and dispatching `processUpdates` before routing unhandled Topic messages.
  - Runtime context registry (`src/runtime.mjs`) capturing `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, and workspace `projectId` per `(chatId, messageThreadId)` into `.state/runtime.json`.
  - Loopback-validated Connect HTTP+JSON client (`src/antigravity.mjs`) for Antigravity `ConversationService` (`CreateConversation`, `ListConversations`, `GetConversation`).

## [1.0.0] — 2026-11-30

### Added
- **Interactive Telegram Confirmation Bridge (`#1`, `#2`, `#3`, `#4`, `#5`, `#6`, `#7`):**
  - `PreToolUse` policy evaluation (`src/policy.mjs`) gating unsandboxed commands, daemons, destructive shell commands, outside-workspace access, and sensitive files.
  - File-locked single-leader `getUpdates` approval broker (`src/broker.mjs`) with inline **Approve**, **Deny**, **Session Grant**, and **Ask in IDE** buttons plus reply-to-card feedback rejection.
  - Non-destructive global/workspace `hooks.json` installer (`src/installer.mjs`) and CLI (`bin/tgsync.mjs`).
  - Conflict-safe chat auto-detection sharing `.state/poller.lock` and `.state/last_chat_event.json` with `my_chat_member` support and manual Chat ID fallback.
- **Full Conversation Mirroring (`#8`, `#9`, `#10`, `#11`):**
  - 6-hook lifecycle support (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`) in `src/hook.mjs`.
  - Markdown-to-Telegram HTML formatter & balanced code-fence chunker (`src/markdown.mjs`) with `429` retry and plain-text fallback (`src/telegram.mjs`).
  - File-locked transcript cursor (`src/transcript.mjs`) with `transcript_full.jsonl` fallback, `ask_question` + answer mirroring, and `stream.backfillOnAttach: "latest_turn"` first-attach slicing.
- **Per-Project Topic Streams (`#12`, `#13`, `#14`):**
  - Automatic per-project Telegram Topic creation (`createForumTopic`), deleted-topic recovery, and manual `routing.projects` overrides (`src/routing.mjs`).
  - Guided `npm run setup-topics`, `npm run topics`, and `npm run simulate-stream` commands.
- **Project Governance Baseline:**
  - Added `SRS.md`, `ARCHITECTURE.md`, `WBS.md`, `CHANGELOG.md`, GitHub Issue/PR templates, and `.wbs/` token telemetry.
