import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './config.mjs';
import { extractProjectIdentity, loadTopicsState } from './routing.mjs';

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

async function acquireLock(lockFile, maxWaitMs = 800) {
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
        Date.now() - (existing.acquiredAt ?? 0) > 15_000;
      if (stale) {
        unlinkSafe(lockFile);
        continue;
      }
      await sleep(20);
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

export function makeTopicKey(chatId, messageThreadId = null) {
  const threadPart = messageThreadId != null ? String(messageThreadId) : 'root';
  return `${String(chatId)}::${threadPart}`;
}

export function loadRuntimeState(runtimeFile = path.join(STATE_DIR, 'runtime.json')) {
  const raw = readJsonSafe(runtimeFile, {
    lsAddress: '',
    csrfToken: '',
    updatedAt: 0,
    projects: {},
  });
  return {
    lsAddress: typeof raw.lsAddress === 'string' ? raw.lsAddress : '',
    csrfToken: typeof raw.csrfToken === 'string' ? raw.csrfToken : '',
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    projects: raw.projects && typeof raw.projects === 'object' ? raw.projects : {},
  };
}

export async function recordAntigravityRuntime({
  payload = {},
  target = null,
  env = process.env,
  stateDir = STATE_DIR,
} = {}) {
  const runtimeFile = path.join(stateDir, 'runtime.json');
  const lockFile = path.join(stateDir, 'runtime.lock');

  const locked = await acquireLock(lockFile);
  if (!locked) return null;

  try {
    const state = loadRuntimeState(runtimeFile);

    const lsAddress = String(env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
    const csrfToken = String(env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
    const projectId = String(env.ANTIGRAVITY_PROJECT_ID ?? '').trim();
    const convId = String(
      payload?.conversationId ??
      payload?.conversation_id ??
      env.ANTIGRAVITY_CONVERSATION_ID ??
      ''
    ).trim();

    if (lsAddress) state.lsAddress = lsAddress;
    if (csrfToken) state.csrfToken = csrfToken;

    if (target?.chatId) {
      const identity = extractProjectIdentity(payload);
      const key = makeTopicKey(target.chatId, target.messageThreadId ?? null);
      const prev = state.projects[key] ?? {};
      state.projects[key] = {
        chatId: String(target.chatId),
        messageThreadId: target.messageThreadId ?? null,
        workspacePath: identity.workspacePath || prev.workspacePath || '',
        projectName: identity.projectName || prev.projectName || 'General',
        projectId: projectId || prev.projectId || '',
        lastConversationId: convId || prev.lastConversationId || '',
        updatedAt: Date.now(),
      };
    }

    state.updatedAt = Date.now();
    writeJsonAtomic(runtimeFile, state);
    return state;
  } finally {
    releaseLock(lockFile);
  }
}

export function resolveProjectForTelegramMessage({
  chatId,
  messageThreadId = null,
  stateDir = STATE_DIR,
  config = {},
}) {
  const runtime = loadRuntimeState(path.join(stateDir, 'runtime.json'));
  const key = makeTopicKey(chatId, messageThreadId);
  if (runtime.projects[key]) {
    return runtime.projects[key];
  }

  if (messageThreadId != null) {
    const topicsState = loadTopicsState(path.join(stateDir, 'topics.json'));
    for (const topic of Object.values(topicsState.topics)) {
      if (
        String(topic.chatId) === String(chatId) &&
        Number(topic.messageThreadId) === Number(messageThreadId)
      ) {
        // Inherit projectId from any runtime entry sharing the same workspacePath
        const matchingRuntime = Object.values(runtime.projects).find(
          (p) => p.workspacePath && p.workspacePath === topic.projectKey && p.projectId
        );
        return {
          chatId: String(chatId),
          messageThreadId: Number(messageThreadId),
          workspacePath: topic.projectKey || '',
          projectName: topic.projectName || 'Project',
          projectId: matchingRuntime?.projectId || '',
          lastConversationId: matchingRuntime?.lastConversationId || '',
        };
      }
    }

    for (const [projectKey, route] of Object.entries(config?.routing?.projects ?? {})) {
      if (projectKey === '*') continue;
      const routeChatId = typeof route === 'object' && route?.chatId ? String(route.chatId) : String(config.chatId || '');
      const routeThreadId = typeof route === 'number'
        ? route
        : (typeof route === 'object' && route?.messageThreadId != null ? Number(route.messageThreadId) : null);
      if (routeChatId === String(chatId) && routeThreadId === Number(messageThreadId)) {
        return {
          chatId: String(chatId),
          messageThreadId: Number(messageThreadId),
          workspacePath: projectKey.startsWith('/') ? projectKey : '',
          projectName: path.basename(projectKey) || projectKey,
          projectId: '',
          lastConversationId: '',
        };
      }
    }
  }

  return null;
}
