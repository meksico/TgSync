import path from 'node:path';
import { ensureStateDirs } from './config.mjs';
import {
  getKnownChatIds,
  processUpdates,
  readOffset,
  refreshPollerLock,
  releasePollerLock,
  saveOffset,
  tryAcquirePollerLock,
} from './broker.mjs';
import { createConversationClient } from './antigravity.mjs';
import {
  captureRuntimeFromEnv,
  loadRuntimeState,
  removeDaemonPid,
  resolveProjectForTelegramMessage,
  writeDaemonPid,
} from './runtime.mjs';
import { createTelegramClient, escapeHtml } from './telegram.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function makePromptTitle(text) {
  const firstLine = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || 'Telegram Prompt';
  const clipped = firstLine.length > 60 ? `${firstLine.slice(0, 57)}…` : firstLine;
  return `[TG] ${clipped}`;
}

export function isAuthorizedPromptSender(msg, config) {
  if (!msg || msg.from?.is_bot) return false;
  const chatId = msg.chat?.id != null ? String(msg.chat.id) : '';
  const fromId = msg.from?.id != null ? String(msg.from.id) : '';
  const chatType = String(msg.chat?.type ?? '');

  if (!chatId || !fromId) return false;

  if (chatType === 'group' || chatType === 'supergroup') {
    const knownChats = getKnownChatIds(config);
    if (knownChats.size > 0 && !knownChats.has(chatId)) return false;
    return Array.isArray(config.allowedUserIds) &&
      config.allowedUserIds.length > 0 &&
      config.allowedUserIds.includes(fromId);
  }

  if (chatType === 'private') {
    if (config.chatId && String(config.chatId) !== chatId) return false;
    if (Array.isArray(config.allowedUserIds) && config.allowedUserIds.length > 0) {
      return config.allowedUserIds.includes(fromId);
    }
    return true;
  }

  return false;
}

export async function handleIncomingPromptMessage(
  msg,
  { config, tgClient, createAgClient = createConversationClient, env = process.env }
) {
  if (!msg || msg.from?.is_bot) {
    return { handled: false, reason: 'bot' };
  }

  const text = String(msg.text ?? '').trim();
  if (!text || /^\/start(?:@\S+)?(?:\s|$)/i.test(text)) {
    return { handled: false, reason: 'ignored' };
  }

  if (!isAuthorizedPromptSender(msg, config)) {
    const chatType = String(msg.chat?.type ?? '');
    const chatId = String(msg.chat?.id ?? '');
    const knownChats = getKnownChatIds(config);
    if ((chatType === 'group' || chatType === 'supergroup') && knownChats.has(chatId)) {
      console.error(
        `[tgsync] Ignored unauthorized group prompt in chat ${chatId} from user ${msg.from?.id}. Configure TELEGRAM_ALLOWED_USER_IDS in .env.`
      );
    }
    return { handled: false, reason: 'unauthorized' };
  }

  const chatId = String(msg.chat.id);
  const messageThreadId = msg.message_thread_id != null ? Number(msg.message_thread_id) : null;
  const chatType = String(msg.chat?.type ?? '');

  const project = resolveProjectForTelegramMessage({
    chatId,
    messageThreadId,
    stateDir: config.stateDir,
    config,
  });

  const runtime = loadRuntimeState(path.join(config.stateDir, 'runtime.json'));
  const lsAddress = String(env.ANTIGRAVITY_LS_ADDRESS ?? '').trim() || runtime.lsAddress;
  const csrfToken = String(env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim() || runtime.csrfToken;

  if (!lsAddress || !csrfToken) {
    await tgClient.sendMessage({
      chatId,
      messageThreadId,
      html:
        '⚠️ <b>Antigravity LS runtime not captured yet.</b>\n' +
        'Run <code>npm run capture-runtime</code> (or start <code>npm run daemon</code>) from an Antigravity shell so TgSync captures the local endpoint, then try again.',
      disableNotification: true,
    }).catch(() => {});
    return { handled: false, reason: 'missing_runtime' };
  }

  if (!project && (chatType === 'group' || chatType === 'supergroup' || messageThreadId != null)) {
    await tgClient.sendMessage({
      chatId,
      messageThreadId,
      html: '⚠️ <b>Unmapped Topic</b>\nSend one turn inside the target Antigravity workspace first so TgSync links this Topic to that project.',
      disableNotification: true,
    }).catch(() => {});
    return { handled: false, reason: 'unmapped_topic' };
  }

  const resolvedProjectId =
    project?.projectId ||
    (project?.workspacePath ? runtime.workspaceProjects?.[project.workspacePath] : '') ||
    runtime.defaultProjectId ||
    undefined;

  try {
    const agClient = createAgClient({ lsAddress, csrfToken });
    const result = await agClient.createConversation({
      projectId: resolvedProjectId,
      title: makePromptTitle(text),
      model: config.daemon?.defaultModel || 'flash',
      tags: ['tgsync'],
      promptText: text,
    });

    const conversationId = String(result?.conversation?.id || result?.id || '');
    const shortId = conversationId ? conversationId.slice(0, 8) : 'new';
    const projectLabel = project?.projectName || 'General';

    await tgClient.sendMessage({
      chatId,
      messageThreadId,
      html: `📨 <b>Started in Antigravity</b> <code>[${escapeHtml(projectLabel)}]</code> · Session <code>#${escapeHtml(shortId)}</code>`,
      disableNotification: true,
    }).catch(() => {});

    return { handled: true, conversationId };
  } catch (err) {
    const errMsg = String(err?.message || 'Unknown error');
    const isStaleEndpoint =
      err?.statusCode === 401 ||
      err?.statusCode === 403 ||
      /fetch failed|ECONNREFUSED|connect/i.test(errMsg);
    const hint = isStaleEndpoint
      ? '\nHint: Antigravity may have restarted — run <code>npm run capture-runtime</code> from an Antigravity shell to refresh the endpoint.'
      : '';
    await tgClient.sendMessage({
      chatId,
      messageThreadId,
      html: `❌ <b>Failed to reach Antigravity:</b> <code>${escapeHtml(errMsg)}</code>${hint}`,
      disableNotification: true,
    }).catch(() => {});
    return { handled: false, reason: 'api_error', error: err?.message };
  }
}

export async function runDaemon(
  config,
  {
    tgClient: providedClient = null,
    createAgClient = createConversationClient,
    signal = null,
    env = process.env,
    workspacePath = process.cwd(),
  } = {}
) {
  if (!config.botToken) {
    throw new Error('TELEGRAM_BOT_TOKEN is missing. Run `npm run setup` first.');
  }

  const tgClient = providedClient ?? createTelegramClient(config.botToken);
  const stateDir = config.stateDir;
  ensureStateDirs(stateDir);

  const pendingDir = path.join(stateDir, 'pending');
  const responsesDir = path.join(stateDir, 'responses');
  const grantsFile = path.join(stateDir, 'grants.json');
  const lockFile = path.join(stateDir, 'poller.lock');
  const offsetFile = path.join(stateDir, 'offset.json');
  const runtimeFile = path.join(stateDir, 'runtime.json');
  const pidFile = path.join(stateDir, 'daemon.pid');

  // Auto-capture Antigravity LS runtime if launched from an Antigravity shell
  if (env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN) {
    const existingRuntime = loadRuntimeState(runtimeFile);
    const hasMappedProjects = Object.keys(existingRuntime.projects).length > 0;
    const capture = await captureRuntimeFromEnv({
      env,
      workspacePath,
      chatId: !hasMappedProjects && config.chatId ? config.chatId : '',
      messageThreadId: config.routing?.defaultThreadId ?? null,
      stateDir,
    });
    if (capture.captured) {
      console.error(
        `[tgsync] Captured Antigravity LS runtime (${capture.lsAddress}` +
        `${capture.projectId ? `, project: ${capture.projectId}` : ''})`
      );
    }
  }

  const runtimeAtStart = loadRuntimeState(runtimeFile);
  writeDaemonPid(
    {
      pid: process.pid,
      lsAddress: env.ANTIGRAVITY_LS_ADDRESS || runtimeAtStart.lsAddress || '',
      model: config.daemon?.defaultModel || 'flash',
    },
    pidFile
  );

  let stopping = Boolean(signal?.aborted);
  const onAbort = () => {
    stopping = true;
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const onSig = () => {
    stopping = true;
  };
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);

  let holdsLock = false;
  let primedOffset = false;
  let printedLockNotice = false;

  try {
    while (!stopping) {
      if (!holdsLock) {
        holdsLock = tryAcquirePollerLock(lockFile);
      } else {
        holdsLock = refreshPollerLock(lockFile);
      }

      if (!holdsLock) {
        if (!printedLockNotice) {
          console.error('[tgsync] Daemon waiting politely while an active hook holds poller.lock...');
          printedLockNotice = true;
        }
        await sleep(250);
        continue;
      }
      printedLockNotice = false;

      if (!primedOffset && readOffset(offsetFile) === null) {
        try {
          const initial = await tgClient.getUpdates({ offset: -1, timeoutSeconds: 0 });
          if (Array.isArray(initial) && initial.length > 0) {
            saveOffset(offsetFile, initial[initial.length - 1].update_id + 1);
          }
        } catch {
          // Non-fatal
        }
        primedOffset = true;
      }

      const offset = readOffset(offsetFile);
      try {
        const updates = await tgClient.getUpdates({
          offset,
          timeoutSeconds: config.daemon?.pollTimeoutSeconds ?? 4,
          allowedUpdates: ['callback_query', 'message', 'my_chat_member'],
        });

        if (Array.isArray(updates) && updates.length > 0) {
          saveOffset(offsetFile, updates[updates.length - 1].update_id + 1);
          const { handledUpdateIds } = await processUpdates(updates, {
            pendingDir,
            responsesDir,
            grantsFile,
            config,
            tgClient,
            stateDir,
          });

          for (const update of updates) {
            if (stopping) break;
            if (update.message && !handledUpdateIds.has(update.update_id)) {
              await handleIncomingPromptMessage(update.message, {
                config,
                tgClient,
                createAgClient,
                env,
              });
            }
          }
        }
      } catch (err) {
        const isConflict =
          err?.statusCode === 409 ||
          err?.errorCode === 409 ||
          /Conflict:/i.test(String(err?.message ?? ''));
        if (isConflict) {
          console.error('[tgsync] Daemon saw Telegram 409 Conflict — yielding lock for 2s...');
          releasePollerLock(lockFile);
          holdsLock = false;
          await sleep(2000);
        } else {
          console.error('[tgsync] Daemon poll error:', err?.message || err);
          await sleep(1000);
        }
      }
    }
  } finally {
    process.removeListener('SIGINT', onSig);
    process.removeListener('SIGTERM', onSig);
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    if (holdsLock) {
      releasePollerLock(lockFile);
    }
    removeDaemonPid(process.pid, pidFile);
  }
}
