import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureStateDirs, saveGrant } from './config.mjs';
import { sendMessageWithTopicRecovery } from './routing.mjs';
import { buildInlineKeyboard, formatConfirmationHtml } from './telegram.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function unlinkSafe(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore ENOENT
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function pruneStaleStateFiles(stateDir, maxAgeMs = 60 * 60 * 1000) {
  const now = Date.now();
  for (const sub of ['pending', 'responses']) {
    const dir = path.join(stateDir, sub);
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > maxAgeMs) {
          unlinkSafe(full);
        }
      } catch {
        // Ignore
      }
    }
  }
}

export function tryAcquirePollerLock(lockFile) {
  try {
    const fd = fs.openSync(lockFile, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') return false;
    const existing = readJsonSafe(lockFile);
    const staleLock = !existing || !isProcessAlive(existing.pid) || (Date.now() - (existing.acquiredAt ?? 0) > 60_000);
    if (staleLock) {
      unlinkSafe(lockFile);
      try {
        const fd = fs.openSync(lockFile, 'wx', 0o600);
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
        fs.closeSync(fd);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

export function refreshPollerLock(lockFile) {
  try {
    const existing = readJsonSafe(lockFile);
    if (existing?.pid === process.pid) {
      writeJsonAtomic(lockFile, { pid: process.pid, acquiredAt: Date.now() });
      return true;
    }
  } catch {
    // Ignore
  }
  return false;
}

export function releasePollerLock(lockFile) {
  const existing = readJsonSafe(lockFile);
  if (existing?.pid === process.pid) {
    unlinkSafe(lockFile);
  }
}

export function readOffset(offsetFile) {
  const data = readJsonSafe(offsetFile);
  return Number.isInteger(data?.offset) ? data.offset : null;
}

export function saveOffset(offsetFile, offset) {
  writeJsonAtomic(offsetFile, { offset, updatedAt: Date.now() });
}

export function extractChatEventFromUpdate(update) {
  const msg = update?.message ?? update?.channel_post ?? null;
  if (msg?.chat?.id) {
    const label = msg.chat.username
      ? `@${msg.chat.username}`
      : [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(' ') || msg.chat.title || 'chat';
    return {
      chatId: String(msg.chat.id),
      label,
      chatType: String(msg.chat.type ?? ''),
      isForum: Boolean(msg.chat.is_forum),
      userId: msg.from?.id ? String(msg.from.id) : '',
      receivedAt: Date.now(),
    };
  }

  const member = update?.my_chat_member ?? null;
  if (member?.chat?.id) {
    const label = member.chat.username
      ? `@${member.chat.username}`
      : [member.chat.first_name, member.chat.last_name].filter(Boolean).join(' ') || member.chat.title || 'chat';
    return {
      chatId: String(member.chat.id),
      label,
      chatType: String(member.chat.type ?? ''),
      isForum: Boolean(member.chat.is_forum),
      userId: member.from?.id ? String(member.from.id) : '',
      receivedAt: Date.now(),
    };
  }

  return null;
}

function isAuthorizedSender(chatId, fromUserId, expectedChatId, config) {
  if (expectedChatId != null && String(chatId) !== String(expectedChatId)) return false;
  if (Array.isArray(config.allowedUserIds) && config.allowedUserIds.length > 0) {
    return config.allowedUserIds.includes(String(fromUserId));
  }
  return true;
}

export function getKnownChatIds(config) {
  const chats = new Set();
  if (config?.chatId) chats.add(String(config.chatId));
  for (const route of Object.values(config?.routing?.projects ?? {})) {
    if (route && typeof route === 'object' && route.chatId) {
      chats.add(String(route.chatId));
    }
  }
  return chats;
}

function loadAllPending(pendingDir) {
  const map = new Map();
  let files = [];
  try {
    files = fs.readdirSync(pendingDir);
  } catch {
    return map;
  }
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const data = readJsonSafe(path.join(pendingDir, file));
    if (data?.requestId) {
      map.set(data.requestId, data);
    }
  }
  return map;
}

export async function processUpdates(updates, { pendingDir, responsesDir, grantsFile, config, tgClient, stateDir }) {
  const handledUpdateIds = new Set();
  if (!Array.isArray(updates) || updates.length === 0) return { handledUpdateIds };

  const pendingMap = loadAllPending(pendingDir);
  const resolvedStateDir = stateDir ?? config?.stateDir ?? (pendingDir ? path.dirname(pendingDir) : null);

  for (const update of updates) {
    const chatEvent = extractChatEventFromUpdate(update);
    if (chatEvent && resolvedStateDir) {
      try {
        writeJsonAtomic(path.join(resolvedStateDir, 'last_chat_event.json'), chatEvent);
      } catch {
        // Non-fatal
      }
    }

    // 1. Inline button tap (callback_query)
    if (update.callback_query) {
      const cq = update.callback_query;
      const dataStr = String(cq.data ?? '');
      const chatId = cq.message?.chat?.id;
      const fromId = cq.from?.id;

      if (!dataStr.startsWith('ag:')) continue;
      if (update.update_id != null) handledUpdateIds.add(update.update_id);

      const parts = dataStr.split(':');
      const reqId = parts[1];
      const action = parts[2];
      const pending = pendingMap.get(reqId);

      if (!pending) {
        const knownChats = getKnownChatIds(config);
        const chatAllowed = knownChats.size === 0 || knownChats.has(String(chatId));
        if (!chatAllowed || !isAuthorizedSender(chatId, fromId, null, config)) {
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: '⛔ Unauthorized user or chat',
            showAlert: true,
          }).catch(() => {});
          continue;
        }
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Request already resolved or expired',
        }).catch(() => {});
        continue;
      }

      const expectedChatId = pending.chatId ?? config.chatId;
      if (!isAuthorizedSender(chatId, fromId, expectedChatId, config)) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⛔ Unauthorized user or chat',
          showAlert: true,
        }).catch(() => {});
        continue;
      }

      let resolution;
      let toastText;

      if (action === 'approve') {
        resolution = { outcome: 'approve', via: 'button' };
        toastText = '✅ Approved';
      } else if (action === 'session') {
        if (pending.grantSuggestion) {
          saveGrant(pending.grantSuggestion, {
            conversationId: pending.conversationId,
            grantsFile,
          });
        }
        resolution = {
          outcome: 'approve',
          via: 'session_grant',
          grant: pending.grantSuggestion,
        };
        toastText = '🔓 Approved for session';
      } else if (action === 'ide') {
        resolution = { outcome: 'ide', via: 'button' };
        toastText = '🖥 Deferred to Antigravity IDE';
      } else {
        resolution = { outcome: 'deny', via: 'button' };
        toastText = '❌ Denied';
      }

      writeJsonAtomic(path.join(responsesDir, `${reqId}.json`), resolution);
      unlinkSafe(path.join(pendingDir, `${reqId}.json`));
      pendingMap.delete(reqId);

      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: toastText,
      }).catch(() => {});

      const msgId = pending.messageId ?? cq.message?.message_id;
      if (msgId && pending.evaluation) {
        const updatedHtml = formatConfirmationHtml(pending.evaluation, resolution);
        await tgClient.editMessageText({
          chatId: expectedChatId,
          messageId: msgId,
          html: updatedHtml,
        }).catch(() => {});
      }
      continue;
    }

    // 2. Text reply to a pending confirmation card
    if (update.message?.reply_to_message?.message_id && update.message?.text) {
      const msg = update.message;
      const chatId = msg.chat?.id;
      const fromId = msg.from?.id;

      const replyToId = msg.reply_to_message.message_id;
      const text = msg.text.trim();

      let matchedPending = null;
      for (const p of pendingMap.values()) {
        const pChat = p.chatId ?? config.chatId;
        if (p.messageId === replyToId && String(pChat) === String(chatId)) {
          matchedPending = p;
          break;
        }
      }
      if (!matchedPending) continue;
      if (update.update_id != null) handledUpdateIds.add(update.update_id);
      if (!isAuthorizedSender(chatId, fromId, matchedPending.chatId ?? config.chatId, config)) continue;

      const isApproveText = /^(y|yes|ok|approve|allow|proceed)$/i.test(text);
      const resolution = isApproveText
        ? { outcome: 'approve', via: 'reply' }
        : { outcome: 'deny', via: 'reply', customReason: text };

      writeJsonAtomic(path.join(responsesDir, `${matchedPending.requestId}.json`), resolution);
      unlinkSafe(path.join(pendingDir, `${matchedPending.requestId}.json`));
      pendingMap.delete(matchedPending.requestId);

      if (matchedPending.messageId && matchedPending.evaluation) {
        const updatedHtml = formatConfirmationHtml(matchedPending.evaluation, resolution);
        await tgClient.editMessageText({
          chatId: matchedPending.chatId ?? config.chatId,
          messageId: matchedPending.messageId,
          html: updatedHtml,
        }).catch(() => {});
      }
    }
  }

  return { handledUpdateIds };
}

/**
 * Sends an interactive Telegram confirmation message and waits for user action
 * using a file-locked single-leader `getUpdates` loop so parallel tool calls
 * never trigger HTTP 409 Conflict.
 */
export async function requestTelegramConfirmation(evaluation, config, tgClient, { target, payload } = {}) {
  const stateDir = config.stateDir;
  ensureStateDirs(stateDir);
  pruneStaleStateFiles(stateDir);

  const effectiveTarget = target ?? {
    chatId: config.chatId,
    messageThreadId: config.routing?.defaultThreadId ?? null,
    autoCreated: false,
  };

  const pendingDir = path.join(stateDir, 'pending');
  const responsesDir = path.join(stateDir, 'responses');
  const lockFile = path.join(stateDir, 'poller.lock');
  const offsetFile = path.join(stateDir, 'offset.json');
  const grantsFile = path.join(stateDir, 'grants.json');

  const requestId = crypto.randomBytes(6).toString('hex');
  const pendingFile = path.join(pendingDir, `${requestId}.json`);
  const responseFile = path.join(responsesDir, `${requestId}.json`);

  // Prime offset if not initialized yet so old historical messages aren't replayed
  if (readOffset(offsetFile) === null && tryAcquirePollerLock(lockFile)) {
    try {
      const initial = await tgClient.getUpdates({ offset: -1, timeoutSeconds: 0 });
      if (Array.isArray(initial) && initial.length > 0) {
        saveOffset(offsetFile, initial[initial.length - 1].update_id + 1);
      }
    } catch {
      // Non-fatal
    } finally {
      releasePollerLock(lockFile);
    }
  }

  const pendingRecord = {
    requestId,
    chatId: String(effectiveTarget.chatId),
    messageThreadId: effectiveTarget.messageThreadId ?? null,
    messageId: null,
    conversationId: evaluation.details?.conversationId || '',
    evaluation,
    grantSuggestion: evaluation.grantSuggestion ?? null,
    createdAt: Date.now(),
  };

  // Register pending file BEFORE sendMessage so ultra-fast taps never miss
  writeJsonAtomic(pendingFile, pendingRecord);

  let sentMessage;
  try {
    const html = formatConfirmationHtml(evaluation, null);
    const replyMarkup = buildInlineKeyboard(requestId, evaluation.grantSuggestion);
    sentMessage = await sendMessageWithTopicRecovery(
      effectiveTarget,
      { html, replyMarkup },
      payload ?? {
        workspacePaths: evaluation.details?.workspacePaths ?? [],
        conversationId: evaluation.details?.conversationId ?? '',
      },
      config,
      tgClient
    );
    pendingRecord.messageId = sentMessage.message_id;
    pendingRecord.messageThreadId = effectiveTarget.messageThreadId ?? null;
    // Update pending record only if not already resolved during sendMessage flight
    if (fs.existsSync(pendingFile) && !fs.existsSync(responseFile)) {
      writeJsonAtomic(pendingFile, pendingRecord);
    }
  } catch (err) {
    unlinkSafe(pendingFile);
    throw err;
  }

  const deadline = Date.now() + config.timeoutSeconds * 1000;
  let holdsLock = false;
  let cleanedUp = false;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    unlinkSafe(pendingFile);
    if (holdsLock) {
      releasePollerLock(lockFile);
      holdsLock = false;
    }
  };

  const onSignal = () => {
    cleanup();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  try {
    while (Date.now() < deadline) {
      // Check if our response arrived (written either by us or another leader process)
      if (fs.existsSync(responseFile)) {
        const resolution = readJsonSafe(responseFile);
        unlinkSafe(responseFile);
        if (resolution) return resolution;
      }

      if (!holdsLock) {
        holdsLock = tryAcquirePollerLock(lockFile);
      } else {
        holdsLock = refreshPollerLock(lockFile);
      }

      if (holdsLock) {
        const remainingSec = Math.max(1, Math.floor((deadline - Date.now()) / 1000));
        const pollSeconds = Math.min(3, remainingSec);
        const offset = readOffset(offsetFile);

        try {
          const updates = await tgClient.getUpdates({
            offset,
            timeoutSeconds: pollSeconds,
          });
          if (Array.isArray(updates) && updates.length > 0) {
            const nextOffset = updates[updates.length - 1].update_id + 1;
            saveOffset(offsetFile, nextOffset);
            await processUpdates(updates, {
              pendingDir,
              responsesDir,
              grantsFile,
              config,
              tgClient,
            });
          }
        } catch (err) {
          // On transient network error or 409 conflict, drop lock briefly and retry
          releasePollerLock(lockFile);
          holdsLock = false;
          await sleep(400);
        }
      } else {
        await sleep(150);
      }
    }

    // Check one final time right after deadline
    if (fs.existsSync(responseFile)) {
      const resolution = readJsonSafe(responseFile);
      unlinkSafe(responseFile);
      if (resolution) return resolution;
    }

    // Timeout reached: remove pending record and update Telegram card
    unlinkSafe(pendingFile);
    const timeoutResolution = { outcome: 'timeout', fallback: config.onTimeout };
    if (pendingRecord.messageId) {
      const timeoutHtml = formatConfirmationHtml(evaluation, timeoutResolution);
      await tgClient.editMessageText({
        chatId: pendingRecord.chatId,
        messageId: pendingRecord.messageId,
        html: timeoutHtml,
      }).catch(() => {});
    }
    return timeoutResolution;
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    cleanup();
  }
}
