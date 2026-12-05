import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACP_SESSIONS_FILE, ROOT_DIR, STATE_DIR } from './config.mjs';
import { makeTopicKey } from './runtime.mjs';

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

export function getSessionsFilePath(stateDir = STATE_DIR) {
  return stateDir === STATE_DIR ? ACP_SESSIONS_FILE : path.join(stateDir, 'acp_sessions.json');
}

export function loadSessionsState(stateDir = STATE_DIR) {
  const filePath = getSessionsFilePath(stateDir);
  const raw = readJsonSafe(filePath, { bindings: {}, updatedAt: 0 });
  return {
    bindings: raw?.bindings && typeof raw.bindings === 'object' ? raw.bindings : {},
    updatedAt: typeof raw?.updatedAt === 'number' ? raw.updatedAt : 0,
  };
}

export function saveSessionsState(state, stateDir = STATE_DIR) {
  const filePath = getSessionsFilePath(stateDir);
  const next = {
    bindings: state?.bindings && typeof state.bindings === 'object' ? state.bindings : {},
    updatedAt: Date.now(),
  };
  writeJsonAtomic(filePath, next);
  return next;
}

export function getTopicBinding(chatId, messageThreadId = null, stateDir = STATE_DIR) {
  const state = loadSessionsState(stateDir);
  const key = makeTopicKey(chatId, messageThreadId);
  return state.bindings[key] ?? null;
}

export function upsertTopicBinding(chatId, messageThreadId = null, patch = {}, stateDir = STATE_DIR) {
  const state = loadSessionsState(stateDir);
  const key = makeTopicKey(chatId, messageThreadId);
  const prev = state.bindings[key] ?? {
    chatId: String(chatId),
    messageThreadId: messageThreadId != null ? Number(messageThreadId) : null,
    sessionId: '',
    cwd: '',
    projectName: '',
    model: '',
    thoughtLevel: '',
    mode: '',
    editGrantSessionId: '',
    verbosity: '',
    title: '',
    usage: null,
    updatedAt: 0,
  };

  const next = {
    ...prev,
    ...patch,
    chatId: String(chatId),
    messageThreadId: messageThreadId != null ? Number(messageThreadId) : null,
    updatedAt: Date.now(),
  };
  if (next.cwd && !next.projectName) {
    next.projectName = path.basename(next.cwd) || next.cwd;
  }
  state.bindings[key] = next;
  saveSessionsState(state, stateDir);
  return next;
}

export function listTopicBindings(stateDir = STATE_DIR) {
  const state = loadSessionsState(stateDir);
  return Object.values(state.bindings);
}

export function expandPath(rawPath) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}

/**
 * Discovers candidate project workspaces from `config.acp.projectsRoot`,
 * configured `routing.projects` paths, and `defaultWorkspace`.
 */
export function discoverWorkspaces(config = {}) {
  const seen = new Map();

  const addCandidate = (dirPath) => {
    const resolved = expandPath(dirPath);
    if (!resolved) return;
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isDirectory()) return;
      const real = fs.realpathSync(resolved);
      if (!seen.has(real)) {
        seen.set(real, {
          name: path.basename(real) || real,
          path: real,
        });
      }
    } catch {
      // Skip non-existent paths
    }
  };

  if (config.acp?.defaultWorkspace) {
    addCandidate(config.acp.defaultWorkspace);
  } else {
    addCandidate(ROOT_DIR);
  }

  for (const key of Object.keys(config.routing?.projects ?? {})) {
    if (key.startsWith('/') || key.startsWith('~')) {
      addCandidate(key);
    }
  }

  const projectsRoot = expandPath(config.acp?.projectsRoot || path.dirname(ROOT_DIR));
  if (projectsRoot) {
    try {
      const entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (entry.isDirectory() || entry.isSymbolicLink()) {
          addCandidate(path.join(projectsRoot, entry.name));
        }
      }
    } catch {
      // Ignore unreadable root
    }
  }

  return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveWorkspaceInput(input, config = {}) {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) return null;

  // 1. Direct absolute or ~/ path
  if (trimmed.startsWith('/') || trimmed.startsWith('~')) {
    const resolved = expandPath(trimmed);
    try {
      if (fs.statSync(resolved).isDirectory()) {
        const real = fs.realpathSync(resolved);
        return { name: path.basename(real) || real, path: real };
      }
    } catch {
      return null;
    }
  }

  // 2. Match discovered workspace by exact or case-insensitive name
  const workspaces = discoverWorkspaces(config);
  const exact = workspaces.find((w) => w.name === trimmed);
  if (exact) return exact;
  const lower = trimmed.toLowerCase();
  const ci = workspaces.find((w) => w.name.toLowerCase() === lower);
  if (ci) return ci;

  // 3. Relative path under projectsRoot
  const projectsRoot = expandPath(config.acp?.projectsRoot || path.dirname(ROOT_DIR));
  if (projectsRoot) {
    const candidate = path.resolve(projectsRoot, trimmed);
    try {
      if (fs.statSync(candidate).isDirectory()) {
        const real = fs.realpathSync(candidate);
        return { name: path.basename(real) || real, path: real };
      }
    } catch {
      return null;
    }
  }

  return null;
}
