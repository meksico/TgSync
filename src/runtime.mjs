import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isLoopbackAddress, normalizeLsAddress } from './antigravity.mjs';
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
    defaultProjectId: '',
    workspaceProjects: {},
    updatedAt: 0,
    projects: {},
  });
  return {
    lsAddress: typeof raw.lsAddress === 'string' ? raw.lsAddress : '',
    csrfToken: typeof raw.csrfToken === 'string' ? raw.csrfToken : '',
    defaultProjectId: typeof raw.defaultProjectId === 'string' ? raw.defaultProjectId : '',
    workspaceProjects:
      raw.workspaceProjects && typeof raw.workspaceProjects === 'object'
        ? raw.workspaceProjects
        : {},
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    projects: raw.projects && typeof raw.projects === 'object' ? raw.projects : {},
  };
}

function normalizeWorkspacePath(workspacePath) {
  const raw = String(workspacePath ?? '').trim();
  if (!raw) return '';
  try {
    return path.resolve(raw);
  } catch {
    return raw;
  }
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

    const rawLsAddress = normalizeLsAddress(env.ANTIGRAVITY_LS_ADDRESS ?? '');
    const csrfToken = String(env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
    const projectId = String(env.ANTIGRAVITY_PROJECT_ID ?? '').trim();
    const convId = String(
      payload?.conversationId ??
      payload?.conversation_id ??
      env.ANTIGRAVITY_CONVERSATION_ID ??
      ''
    ).trim();

    if (rawLsAddress && isLoopbackAddress(rawLsAddress)) {
      state.lsAddress = rawLsAddress;
    }
    if (csrfToken) state.csrfToken = csrfToken;

    const identity = extractProjectIdentity(payload);
    const workspacePath = normalizeWorkspacePath(identity.workspacePath);

    if (projectId) {
      state.defaultProjectId = projectId;
      if (workspacePath) {
        state.workspaceProjects[workspacePath] = projectId;
      }
      for (const entry of Object.values(state.projects)) {
        if (!entry || typeof entry !== 'object') continue;
        const entryWs = normalizeWorkspacePath(entry.workspacePath);
        if (workspacePath && entryWs && entryWs === workspacePath) {
          entry.projectId = projectId;
        } else if (!entry.projectId && !workspacePath) {
          entry.projectId = projectId;
        }
      }
    }

    if (target?.chatId) {
      const key = makeTopicKey(target.chatId, target.messageThreadId ?? null);
      const prev = state.projects[key] ?? {};
      const resolvedWs = workspacePath || normalizeWorkspacePath(prev.workspacePath) || '';
      const inheritedProjectId =
        projectId ||
        prev.projectId ||
        (resolvedWs ? state.workspaceProjects[resolvedWs] : '') ||
        state.defaultProjectId ||
        '';
      state.projects[key] = {
        chatId: String(target.chatId),
        messageThreadId: target.messageThreadId ?? null,
        workspacePath: resolvedWs,
        projectName: identity.projectName || prev.projectName || 'General',
        projectId: inheritedProjectId,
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

export async function captureRuntimeFromEnv({
  env = process.env,
  workspacePath = '',
  chatId = '',
  messageThreadId = null,
  stateDir = STATE_DIR,
} = {}) {
  const lsAddress = normalizeLsAddress(env.ANTIGRAVITY_LS_ADDRESS ?? '');
  const csrfToken = String(env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  const projectId = String(env.ANTIGRAVITY_PROJECT_ID ?? '').trim();
  const convId = String(env.ANTIGRAVITY_CONVERSATION_ID ?? '').trim();

  if (!lsAddress || !csrfToken) {
    return {
      captured: false,
      reason: 'missing_env',
      lsAddress,
      projectId,
      workspacePath: normalizeWorkspacePath(workspacePath),
    };
  }

  if (!isLoopbackAddress(lsAddress)) {
    return {
      captured: false,
      reason: 'non_loopback',
      lsAddress,
      projectId,
      workspacePath: normalizeWorkspacePath(workspacePath),
    };
  }

  const resolvedWs = normalizeWorkspacePath(workspacePath);
  const payload = {
    ...(convId ? { conversationId: convId } : {}),
    ...(resolvedWs ? { workspacePaths: [resolvedWs] } : {}),
  };

  const target = chatId
    ? { chatId: String(chatId), messageThreadId: messageThreadId ?? null }
    : null;

  const state = await recordAntigravityRuntime({
    payload,
    target,
    env: {
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      ...(projectId ? { ANTIGRAVITY_PROJECT_ID: projectId } : {}),
      ...(convId ? { ANTIGRAVITY_CONVERSATION_ID: convId } : {}),
    },
    stateDir,
  });

  if (!state) {
    return {
      captured: false,
      reason: 'lock_timeout',
      lsAddress,
      projectId,
      workspacePath: resolvedWs,
    };
  }

  return {
    captured: true,
    reason: 'ok',
    lsAddress: state.lsAddress,
    projectId: projectId || (resolvedWs ? state.workspaceProjects[resolvedWs] : '') || state.defaultProjectId || '',
    workspacePath: resolvedWs,
    mappedProjects: Object.keys(state.projects).length,
  };
}

export function writeDaemonPid(
  { pid = process.pid, engine = 'acp', lsAddress = '', model = 'flash' } = {},
  pidFile = path.join(STATE_DIR, 'daemon.pid')
) {
  writeJsonAtomic(pidFile, {
    pid,
    engine: String(engine || 'acp'),
    lsAddress: normalizeLsAddress(lsAddress),
    model: String(model || 'flash'),
    startedAt: Date.now(),
  });
}

export function removeDaemonPid(
  pid = process.pid,
  pidFile = path.join(STATE_DIR, 'daemon.pid')
) {
  const existing = readJsonSafe(pidFile, null);
  if (!existing || existing.pid === pid) {
    unlinkSafe(pidFile);
  }
}

export function readDaemonStatus(pidFile = path.join(STATE_DIR, 'daemon.pid')) {
  const data = readJsonSafe(pidFile, null);
  if (!data || !Number.isInteger(data.pid)) {
    return { running: false, pid: null, engine: '', startedAt: 0, lsAddress: '', model: '' };
  }
  const alive = isProcessAlive(data.pid);
  if (!alive) {
    return {
      running: false,
      stalePid: data.pid,
      pid: null,
      engine: data.engine ?? '',
      startedAt: data.startedAt ?? 0,
      lsAddress: data.lsAddress ?? '',
      model: data.model ?? '',
    };
  }
  return {
    running: true,
    pid: data.pid,
    engine: data.engine ?? '',
    startedAt: data.startedAt ?? 0,
    lsAddress: data.lsAddress ?? '',
    model: data.model ?? '',
  };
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
