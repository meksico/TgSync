import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './config.mjs';

export const TOPIC_ICON_COLORS = [
  7322096,
  16766590,
  13338331,
  9367192,
  16749490,
  16478047,
];

const UNSUPPORTED_CHAT_TTL_MS = 5 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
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

async function acquireLock(lockFile, maxWaitMs = 2500) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      const existing = readJsonSafe(lockFile, null);
      const stale =
        !existing ||
        !isProcessAlive(existing.pid) ||
        Date.now() - (existing.acquiredAt ?? 0) > 30_000;
      if (stale) {
        unlinkSafe(lockFile);
        continue;
      }
      await sleep(30);
    }
  }
  return false;
}

function releaseLock(lockFile) {
  const existing = readJsonSafe(lockFile, null);
  if (existing?.pid === process.pid) {
    unlinkSafe(lockFile);
  }
}

export function pickTopicIconColor(key) {
  const digest = crypto.createHash('sha256').update(String(key ?? ''), 'utf8').digest();
  return TOPIC_ICON_COLORS[digest[0] % TOPIC_ICON_COLORS.length];
}

function normalizeWorkspacePath(rawPath) {
  const resolved = path.resolve(rawPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function extractProjectIdentity(payload) {
  const rawWp = Array.isArray(payload?.workspacePaths) && payload.workspacePaths[0]
    ? payload.workspacePaths[0]
    : Array.isArray(payload?.workspace_paths) && payload.workspace_paths[0]
      ? payload.workspace_paths[0]
      : payload?.cwd;

  if (!rawWp || typeof rawWp !== 'string' || !rawWp.trim()) {
    return {
      workspacePath: '',
      rawWorkspacePath: '',
      projectName: 'General',
      projectKey: 'global',
    };
  }

  const trimmed = rawWp.trim();
  const canonical = normalizeWorkspacePath(trimmed);
  const projectName = path.basename(canonical) || canonical;
  return {
    workspacePath: canonical,
    rawWorkspacePath: path.resolve(trimmed),
    projectName,
    projectKey: canonical,
  };
}

function normalizeRouteEntry(entry) {
  if (typeof entry === 'number' && Number.isInteger(entry) && entry > 0) {
    return { chatId: null, messageThreadId: entry };
  }
  if (!entry || typeof entry !== 'object') return null;

  const chatId = entry.chatId != null && String(entry.chatId).trim()
    ? String(entry.chatId).trim()
    : null;
  let messageThreadId = null;
  if (entry.messageThreadId != null) {
    const parsed = Number.parseInt(String(entry.messageThreadId), 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      messageThreadId = parsed;
    }
  }
  if (!chatId && messageThreadId == null) return null;
  return { chatId, messageThreadId };
}

export function findManualProjectRoute(identity, config) {
  const projects = config?.routing?.projects;
  if (!projects || typeof projects !== 'object') return null;

  // 1. Exact canonical workspacePath (or rawWorkspacePath)
  if (identity.workspacePath && Object.prototype.hasOwnProperty.call(projects, identity.workspacePath)) {
    const normalized = normalizeRouteEntry(projects[identity.workspacePath]);
    if (normalized) return normalized;
  }
  if (identity.rawWorkspacePath && Object.prototype.hasOwnProperty.call(projects, identity.rawWorkspacePath)) {
    const normalized = normalizeRouteEntry(projects[identity.rawWorkspacePath]);
    if (normalized) return normalized;
  }

  // 2. Exact projectName
  if (identity.projectName && Object.prototype.hasOwnProperty.call(projects, identity.projectName)) {
    const normalized = normalizeRouteEntry(projects[identity.projectName]);
    if (normalized) return normalized;
  }

  // 3. Case-insensitive projectName
  const targetLower = String(identity.projectName ?? '').toLowerCase();
  if (targetLower) {
    for (const [key, val] of Object.entries(projects)) {
      if (key === '*') continue;
      if (key.toLowerCase() === targetLower) {
        const normalized = normalizeRouteEntry(val);
        if (normalized) return normalized;
      }
    }
  }

  // 4. Wildcard '*'
  if (Object.prototype.hasOwnProperty.call(projects, '*')) {
    const normalized = normalizeRouteEntry(projects['*']);
    if (normalized) return normalized;
  }

  return null;
}

export function loadTopicsState(topicsFile = path.join(STATE_DIR, 'topics.json')) {
  const raw = readJsonSafe(topicsFile, { topics: {}, unsupportedChats: {} });
  return {
    topics: raw.topics && typeof raw.topics === 'object' ? raw.topics : {},
    unsupportedChats: raw.unsupportedChats && typeof raw.unsupportedChats === 'object' ? raw.unsupportedChats : {},
  };
}

export function clearTopicsState(topicsFile = path.join(STATE_DIR, 'topics.json')) {
  unlinkSafe(topicsFile);
}

export async function resolveTelegramTarget(payload, config, tgClient, { forceRecreate = false } = {}) {
  const identity = extractProjectIdentity(payload);
  const manual = findManualProjectRoute(identity, config);
  if (manual) {
    return {
      chatId: manual.chatId || config.chatId,
      messageThreadId: manual.messageThreadId ?? null,
      projectName: identity.projectName,
      projectKey: identity.projectKey,
      source: 'manual',
      autoCreated: false,
    };
  }

  const defaultTarget = {
    chatId: config.chatId,
    messageThreadId: config.routing?.defaultThreadId ?? null,
    projectName: identity.projectName,
    projectKey: identity.projectKey,
    source: 'default',
    autoCreated: false,
  };

  if (config.routing?.mode !== 'auto_topics' || !tgClient?.createForumTopic || !config.chatId) {
    return defaultTarget;
  }

  const stateDir = config.stateDir ?? STATE_DIR;
  const topicsFile = path.join(stateDir, 'topics.json');
  const lockFile = path.join(stateDir, 'topics.lock');

  const locked = await acquireLock(lockFile);
  if (!locked) {
    console.error('[tgsync] Timed out waiting for topics lock; using default chat target.');
    return defaultTarget;
  }

  try {
    const state = loadTopicsState(topicsFile);
    const chatKey = String(config.chatId);
    const cacheKey = `${chatKey}::${identity.projectKey}`;

    if (forceRecreate) {
      delete state.topics[cacheKey];
      delete state.unsupportedChats[chatKey];
    } else if (state.topics[cacheKey]?.messageThreadId != null) {
      return {
        chatId: chatKey,
        messageThreadId: state.topics[cacheKey].messageThreadId,
        projectName: identity.projectName,
        projectKey: identity.projectKey,
        source: 'auto_topic',
        autoCreated: true,
      };
    }

    const unsupported = state.unsupportedChats[chatKey];
    if (unsupported && Date.now() - (unsupported.checkedAt ?? 0) < UNSUPPORTED_CHAT_TTL_MS) {
      return defaultTarget;
    }

    const topicName = `${config.routing?.topicNamePrefix || ''}${identity.projectName}`.slice(0, 128);
    const iconColor = pickTopicIconColor(identity.projectKey);

    try {
      const topic = await tgClient.createForumTopic({
        chatId: chatKey,
        name: topicName,
        iconColor,
      });
      const messageThreadId = topic?.message_thread_id;
      if (messageThreadId != null) {
        state.topics[cacheKey] = {
          chatId: chatKey,
          projectKey: identity.projectKey,
          projectName: identity.projectName,
          messageThreadId,
          iconColor,
          createdAt: Date.now(),
        };
        delete state.unsupportedChats[chatKey];
        writeJsonAtomic(topicsFile, state);
        return {
          chatId: chatKey,
          messageThreadId,
          projectName: identity.projectName,
          projectKey: identity.projectKey,
          source: 'auto_topic',
          autoCreated: true,
        };
      }
      return defaultTarget;
    } catch (err) {
      const msg = String(err?.message ?? '');
      if (/not a forum|not enough rights|can't create|forbidden|bad request/i.test(msg)) {
        state.unsupportedChats[chatKey] = {
          reason: msg,
          checkedAt: Date.now(),
        };
        writeJsonAtomic(topicsFile, state);
        console.error(
          `[tgsync] Chat ${chatKey} does not support auto-topics (${msg}). Falling back to flat chat. Run \`npm run setup-topics\` to configure a Forum Group or Bot Threaded Mode.`
        );
      } else {
        console.error(`[tgsync] Failed to create forum topic for ${identity.projectName}: ${msg}`);
      }
      return defaultTarget;
    }
  } finally {
    releaseLock(lockFile);
  }
}

export function isDeletedThreadError(err) {
  return /message thread not found|TOPIC_DELETED|TOPIC_CLOSED/i.test(String(err?.message ?? ''));
}

export async function sendMessageWithTopicRecovery(target, msgOptions, payload, config, tgClient) {
  const activeTarget = target ?? {
    chatId: config.chatId,
    messageThreadId: config.routing?.defaultThreadId ?? null,
    autoCreated: false,
  };

  try {
    return await tgClient.sendMessage({
      chatId: activeTarget.chatId,
      messageThreadId: activeTarget.messageThreadId ?? null,
      ...msgOptions,
    });
  } catch (err) {
    if (!isDeletedThreadError(err) || activeTarget.messageThreadId == null) {
      throw err;
    }

    if (activeTarget.autoCreated) {
      const fresh = await resolveTelegramTarget(payload, config, tgClient, { forceRecreate: true });
      activeTarget.messageThreadId = fresh.messageThreadId ?? null;
      return tgClient.sendMessage({
        chatId: activeTarget.chatId,
        messageThreadId: activeTarget.messageThreadId,
        ...msgOptions,
      });
    }

    activeTarget.messageThreadId = null;
    return tgClient.sendMessage({
      chatId: activeTarget.chatId,
      messageThreadId: null,
      ...msgOptions,
    });
  }
}
