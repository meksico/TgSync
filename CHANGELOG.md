# Changelog

All notable changes to **TgSync** are documented in this file following [Semantic Versioning](https://semver.org/).

## [Unreleased]

- Planned `v1.1.x` voice-note transcription & slash commands (`#18`).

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
