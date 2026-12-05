# TgSync Architecture (`v2.2.0`)

## 1. Architectural Principles

- **ACP-First Single Host (`agy acp`):** TgSync runs as a native **Agent Client Protocol (JSON-RPC 2.0 over stdio)** client supervising Google Antigravity's official `agy acp` server directly. There is **no terminal TUI** and **no split-brain** between terminal and Telegram: 100% of responses, permissions, and interactive option prompts flow through Telegram.
- **Zero-SSH, Reboot-Safe Operation:** Uses `agy`'s persisted local authentication (`~/.gemini/antigravity-cli/`) directly — no `ANTIGRAVITY_LS_ADDRESS` / `CSRF_TOKEN` capture, no open laptop required, and installs cleanly as a `systemd --user` background service (`npm run install-service`).
- **Zero External Runtime Dependencies:** Built strictly on Node.js 20+ built-ins (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:child_process`, `node:readline/promises`, global `fetch`).
- **Hexagonal Separation:** Transport adapters (`src/acp-client.mjs`, `src/telegram.mjs`), state persistence (`src/session-store.mjs`, `src/config.mjs`), formatting (`src/markdown.mjs`), orchestration (`src/acp-daemon.mjs`), and CLI/service presentation (`bin/tgsync.mjs`, `src/service.mjs`) are cleanly decoupled for deterministic unit and integration testing.
- **Hook Isolation Invariant:** `src/acp-client.mjs` injects `TGSYNC_ACP_MANAGED=1` into the `agy acp` subprocess, and `src/hook.mjs` immediately no-ops when `TGSYNC_ACP_MANAGED=1` — guaranteeing zero double-gating even if legacy hooks remain installed.

---

## 2. Layered Module Structure

| Layer | File(s) | Responsibility |
| :--- | :--- | :--- |
| **CLI & Service Ops** | [bin/tgsync.mjs](bin/tgsync.mjs), [src/service.mjs](src/service.mjs) | `setup`, `daemon`, `status` (full runtime diagnostics), `limits [--json]`, `install-service`, `uninstall-service`, `topics`, legacy hook uninstall |
| **ACP Host Orchestrator** | [src/acp-daemon.mjs](src/acp-daemon.mjs) | Telegram long-poll loop, auth guard, slash command router (`/status`, `/limits`, etc.), per-topic turn orchestration, `session/request_permission` inline cards, `ask_question` interactive option pickers, compact live status editor, image prompt ingestion |
| **Quota & Limits Adapter** | [src/limits.mjs](src/limits.mjs) | Ephemeral PTY probe via official `agy --settings statusLine` JSON hook (zero modification of user `settings.json`, single-flight dedupe, short-lived cache, grouped Telegram HTML & CLI formatters) |
| **ACP Protocol Adapter** | [src/acp-client.mjs](src/acp-client.mjs) | Spawns/supervises `agy acp`, JSON-RPC 2.0 stdio framing, request/response correlation, `session/*` RPCs, permission responses, crash recovery |
| **Session & Workspace Store** | [src/session-store.mjs](src/session-store.mjs) | Atomic persistence of per-chat/topic active `sessionId`, `cwd`, model/mode/effort/verbosity prefs (`.state/acp_sessions.json`), and workspace discovery |
| **Config & Secrets** | [src/config.mjs](src/config.mjs), [config.default.json](config.default.json) | `.env` + `config.default.json` + `config.local.json` merging, `acp` settings (`defaultMode`, `verbosity`, `projectsRoot`, `agyBin`) |
| **Markdown & Telegram Transport** | [src/markdown.mjs](src/markdown.mjs), [src/telegram.mjs](src/telegram.mjs) | Balanced code-fence HTML chunking (`<= 4096` chars), Telegram Bot API (`sendMessage`, `editMessageText` w/ inline keyboards, `deleteMessage`, `answerCallbackQuery`, `sendChatAction`, `setMyCommands`, `getFile` / download), `429` retry, plain-text fallback |
| **Legacy Hook Bridge (Optional/Deprecated)** | [src/hook.mjs](src/hook.mjs), [src/policy.mjs](src/policy.mjs), [src/broker.mjs](src/broker.mjs), [src/transcript.mjs](src/transcript.mjs), [src/installer.mjs](src/installer.mjs) | Retained with `TGSYNC_ACP_MANAGED=1` bypass guard and `antigravity-cli` path fix; disabled by default in `v2.0.0` |

---

## 3. Data Flow Diagram (`v2.0.0`)

```text
Telegram User (Mobile / Desktop — No Laptop / No SSH)
   │  text / photo / slash command / inline button tap / card reply
   ▼
[src/acp-daemon.mjs]  (poller.lock + offset.json + daemon.pid)
   ├── Slash commands (/status, /limits, /project, /sessions, /new, /cancel, /model, /mode, /effort, /verbose)
   │      ├─► [src/session-store.mjs] (.state/acp_sessions.json) + ACP session/* RPCs
   │      └─► [src/limits.mjs] ──ephemeral --settings statusLine──► [agy] (live 5h/weekly quotas)
   ├── Prompt / Photo / Option Answer
   │      └─► [src/acp-client.mjs] ──stdin JSON-RPC──► [agy acp (TGSYNC_ACP_MANAGED=1)]
   │                                                          │
   │  ◄── stdout JSON-RPC notifications & requests ───────────┘
   ├── session/update (tool_call / tool_call_update)
   │      ├─► name === "ask_question" ──► Interactive Telegram Option Picker (inline buttons)
   │      └─► other tools ──────────────► Compact Live Status (single throttled edited message)
   ├── session/request_permission (100% of edit/command/tool approvals, unlimited wait)
   │      └─► Inline Permission Card ([Allow] [Allow Always] [Deny] + Reply-with-feedback)
   │          └─► User tap/reply ──► JSON-RPC response { outcome: { outcome: "selected", optionId } }
   └── session/update (agent_message_chunk) + end_turn
          └─► [src/markdown.mjs] ──► [src/telegram.mjs] ──► Full HTML Agent Reply in Telegram
```

---

## 4. Security Invariants

1. **Credentials Protection:** `.env`, `.state/`, and `config.local.json` are git-ignored and written with `0o600`/`0o700` permissions.
2. **Sender Authorization:** `src/acp-daemon.mjs` enforces strict chat + user authorization (`TELEGRAM_ALLOWED_USER_IDS` required in groups/supergroups, exact `TELEGRAM_CHAT_ID` check in DMs) on every message, command, photo, and inline button callback.
3. **Default Safe Mode & Once-Per-Session Edit Guardrails:** New sessions start in `mode: "default"` (ask before edits and commands in Telegram). Tapping **`🔓 Allow All Edits (This Session)`** on an eligible in-workspace edit card grants silent auto-approval strictly for non-destructive, non-sensitive in-workspace edits within that exact `sessionId` (resetting on `/new`/`/project` and revocable via `/mode default` or `/mode plan`); shell commands, deletions, outside-workspace paths, TgSync secrets, and sensitive files always prompt.
4. **Zero Split-Brain Guard:** `TGSYNC_ACP_MANAGED=1` ensures legacy hooks never intercept or silently pass ACP-managed tool calls.
