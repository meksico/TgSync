# TgSync Architecture (`v1.1.1`)

## 1. Architectural Principles

- **Zero-Daemon Hook Execution + Optional Two-Way Daemon:** Core confirmation bridging and live mirroring run as short-lived Node.js 20+ subprocesses invoked by Google Antigravity's 6 native lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`). An optional cooperative daemon (`npm run daemon`) adds two-way prompt injection from Telegram Topics.
- **Zero External Runtime Dependencies:** Built strictly on Node.js built-ins (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:child_process`, `node:readline/promises`, global `fetch`).
- **Fail-Safe Agent Loop Protection:** `src/hook.mjs` isolates `stdout` exclusively for Antigravity's strict `protojson` decision contract (`{}`, `{"decision":"allow|auto_approve|deny|force_ask"}`, `{"decision":"stop"}`). Streaming errors log only to `stderr` and never block or crash Antigravity.
- **File-Locked Multi-Process Coordination:** Because Antigravity runs parallel tool calls concurrently, all shared local state (`.state/poller.lock`, `.state/topics.lock`, `.state/cursors/<conv>.lock`) uses atomic `O_EXCL` (`wx`) file locks with PID liveness and stale-lock recovery.

---

## 2. Layered Module Structure

| Layer | File(s) | Responsibility |
| :--- | :--- | :--- |
| **CLI & Setup** | [bin/tgsync.mjs](bin/tgsync.mjs) | Interactive setup (`setup`, `setup-topics`), hook installation, `status`, `capture-runtime`, `daemon`, `simulate`, `simulate-stream`, `topics`, `allowlist` |
| **Hook Entrypoint** | [src/hook.mjs](src/hook.mjs) | `--event` router, strict `stdout` guard, signal safety, error isolation |
| **Config & State** | [src/config.mjs](src/config.mjs), [config.default.json](config.default.json) | `.env` + JSON config merging, `stream` & `routing` validation, session/permanent grant persistence |
| **Policy Engine** | [src/policy.mjs](src/policy.mjs) | Evaluates `PreToolUse` calls for sandbox bypass, daemons, destructive commands, outside-workspace access, and sensitive files |
| **Topic Router** | [src/routing.mjs](src/routing.mjs) | Resolves per-project Telegram targets (`manual` > `auto_topics` > `default`), creates/caches forum topics, and recovers deleted threads |
| **Transcript Sync** | [src/transcript.mjs](src/transcript.mjs) | Reads `transcript.jsonl` + `transcript_full.jsonl`, deduplicates `PreInvocation` `lastUserInput`, slices first attach (`backfillOnAttach`), emits questions/answers/tool updates |
| **Confirmation Broker** | [src/broker.mjs](src/broker.mjs) | Single-leader `getUpdates` polling loop, inline Approve/Deny/Session/IDE callbacks, reply-to-card feedback, shared `last_chat_event.json` handover |
| **Two-Way Daemon & LS Client** | [src/daemon.mjs](src/daemon.mjs), [src/runtime.mjs](src/runtime.mjs), [src/antigravity.mjs](src/antigravity.mjs) | Cooperative `poller.lock` listener, `.state/runtime.json` endpoint/project capture, loopback `ConversationService` Connect client |
| **Markdown & Transport** | [src/markdown.mjs](src/markdown.mjs), [src/telegram.mjs](src/telegram.mjs) | Balanced code-fence splitting (`<= 4096` chars), Markdown-to-Telegram HTML escaping, HTTP 429 retry, entity-parse plain-text fallback |
| **Hook Installer** | [src/installer.mjs](src/installer.mjs) | Non-destructive merge/removal of `tgsync` in `~/.gemini/config/hooks.json` or `.agents/hooks.json` with `.bak` backup |

---

## 3. Data Flow Diagram

```text
Antigravity Lifecycle Hook (stdin JSON)
        │
        ▼
  [src/hook.mjs --event <Event>]
        │
        ├──► [src/routing.mjs] ──► .state/topics.json (+ topics.lock)
        │         └─ resolves { chatId, messageThreadId }
        │
        ├──► (SessionStart / PreInvocation / PostToolUse / PostInvocation / Stop)
        │         └─► [src/transcript.mjs] ──► .state/cursors/<conv>.json (+ .lock)
        │                   └─► [src/markdown.mjs] ──► [src/telegram.mjs] ──► Telegram
        │
        └──► (PreToolUse)
                  └─► [src/policy.mjs]
                            ├── safe / granted ──► stdout: {"decision":"allow|auto_approve"}
                            └── confirmation ────► [src/broker.mjs] (+ poller.lock)
                                                        ├── Inline Button / Text Reply
                                                        └── stdout: {"decision":"auto_approve|deny|allow|force_ask"}
```

---

## 4. Security Invariants

1. **Credentials Protection:** `.env`, `.state/`, and `config.local.json` are git-ignored and created with `0o600`/`0o700` permissions. `src/policy.mjs` hard-gates any agent attempt to read or modify TgSync secrets or `hooks.json` (`deferDecision: "force_ask"`, no session grant allowed).
2. **Sender Authorization:** `src/broker.mjs` validates `chatId` against each pending confirmation's target chat (`pending.chatId`) and enforces `TELEGRAM_ALLOWED_USER_IDS` when configured (automatically populated during group/forum setup).
3. **No Broad Shell Grants:** `extractSafeCommandPrefix` refuses to generate session-grant suggestions for compound commands (`&&`, `;`, `|`, `$()`, redirects) or high-risk binaries (`rm`, `sudo`, `sh`, `bash`, `osascript`, etc.).
