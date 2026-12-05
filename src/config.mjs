import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(SRC_DIR, '..');
export const APP_VERSION = '2.2.0';
export const STATE_DIR = path.join(ROOT_DIR, '.state');
export const PENDING_DIR = path.join(STATE_DIR, 'pending');
export const RESPONSES_DIR = path.join(STATE_DIR, 'responses');
export const CURSORS_DIR = path.join(STATE_DIR, 'cursors');
export const TOPICS_FILE = path.join(STATE_DIR, 'topics.json');
export const TOPICS_LOCK_FILE = path.join(STATE_DIR, 'topics.lock');
export const RUNTIME_FILE = path.join(STATE_DIR, 'runtime.json');
export const ACP_SESSIONS_FILE = path.join(STATE_DIR, 'acp_sessions.json');
export const DAEMON_PID_FILE = path.join(STATE_DIR, 'daemon.pid');
export const GRANTS_FILE = path.join(STATE_DIR, 'grants.json');
export const OFFSET_FILE = path.join(STATE_DIR, 'offset.json');
export const POLLER_LOCK_FILE = path.join(STATE_DIR, 'poller.lock');
export const ENV_FILE = path.join(ROOT_DIR, '.env');
export const DEFAULT_CONFIG_FILE = path.join(ROOT_DIR, 'config.default.json');
export const LOCAL_CONFIG_FILE = path.join(ROOT_DIR, 'config.local.json');
export const GLOBAL_HOOKS_FILE = path.join(os.homedir(), '.gemini', 'config', 'hooks.json');

export function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8');
  const env = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    env[key] = val;
  }
  return env;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function ensureStateDirs(stateDir = STATE_DIR) {
  fs.mkdirSync(path.join(stateDir, 'pending'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(stateDir, 'responses'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(stateDir, 'cursors'), { recursive: true, mode: 0o700 });
}

const VALID_TOOL_UPDATE_MODES = new Set(['summary', 'all', 'errors_only', 'off']);
const VALID_ROUTING_MODES = new Set(['auto_topics', 'single']);
const VALID_BACKFILL_MODES = new Set(['latest_turn', 'none', 'full']);
const VALID_ACP_MODES = new Set(['default', 'accept-edits', 'plan']);
const VALID_ACP_VERBOSITY = new Set(['compact', 'quiet', 'verbose']);
const VALID_DAEMON_ENGINES = new Set(['acp', 'legacy']);

export function loadConfig(overrides = {}) {
  const fileEnv = parseEnvFile(overrides.envFile ?? ENV_FILE);
  const getEnv = (key) => overrides.env?.[key] ?? process.env[key] ?? fileEnv[key] ?? '';

  const defaultCfg = readJsonSafe(DEFAULT_CONFIG_FILE, {});
  const localCfg = readJsonSafe(overrides.localConfigFile ?? LOCAL_CONFIG_FILE, {});

  const triggers = {
    ...(defaultCfg.triggers ?? {}),
    ...(localCfg.triggers ?? {}),
    ...(overrides.triggers ?? {}),
  };

  const stream = {
    enabled: true,
    backfillOnAttach: 'latest_turn',
    sessionStart: true,
    userMessages: true,
    agentMessages: true,
    agentQuestions: true,
    includeThinking: false,
    toolUpdates: 'summary',
    stopErrors: true,
    disableNotificationForTools: true,
    ...(defaultCfg.stream ?? {}),
    ...(localCfg.stream ?? {}),
    ...(overrides.stream ?? {}),
  };

  const backfillMode = String(stream.backfillOnAttach ?? 'latest_turn').trim().toLowerCase();
  stream.backfillOnAttach = VALID_BACKFILL_MODES.has(backfillMode) ? backfillMode : 'latest_turn';

  const envStreamEnabled = getEnv('TGSYNC_STREAM_ENABLED').trim().toLowerCase();
  if (envStreamEnabled === 'false' || envStreamEnabled === '0') {
    stream.enabled = false;
  } else if (envStreamEnabled === 'true' || envStreamEnabled === '1') {
    stream.enabled = true;
  }

  const envToolUpdates = getEnv('TGSYNC_STREAM_TOOL_UPDATES').trim().toLowerCase();
  if (VALID_TOOL_UPDATE_MODES.has(envToolUpdates)) {
    stream.toolUpdates = envToolUpdates;
  } else if (!VALID_TOOL_UPDATE_MODES.has(String(stream.toolUpdates).toLowerCase())) {
    stream.toolUpdates = 'summary';
  } else {
    stream.toolUpdates = String(stream.toolUpdates).toLowerCase();
  }

  const botToken = getEnv('TELEGRAM_BOT_TOKEN').trim();
  const chatId = getEnv('TELEGRAM_CHAT_ID').trim();
  const allowedUserIdsRaw = getEnv('TELEGRAM_ALLOWED_USER_IDS').trim();
  const allowedUserIds = allowedUserIdsRaw
    ? allowedUserIdsRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  const envTimeout = Number.parseInt(getEnv('TGSYNC_TIMEOUT_SECONDS'), 10);
  const timeoutSeconds = Number.isFinite(envTimeout) && envTimeout > 0
    ? envTimeout
    : (localCfg.timeoutSeconds ?? defaultCfg.timeoutSeconds ?? 280);

  const hookTimeoutSeconds = Math.max(
    timeoutSeconds + 20,
    localCfg.hookTimeoutSeconds ?? defaultCfg.hookTimeoutSeconds ?? 300
  );

  const onTimeoutRaw = (getEnv('TGSYNC_ON_TIMEOUT') || localCfg.onTimeout || defaultCfg.onTimeout || 'ide').toLowerCase();
  const onTimeout = onTimeoutRaw === 'deny' ? 'deny' : 'ide';

  const routing = {
    mode: 'auto_topics',
    defaultThreadId: null,
    topicNamePrefix: '',
    ...(defaultCfg.routing ?? {}),
    ...(localCfg.routing ?? {}),
    ...(overrides.routing ?? {}),
    projects: {
      ...(defaultCfg.routing?.projects ?? {}),
      ...(localCfg.routing?.projects ?? {}),
      ...(overrides.routing?.projects ?? {}),
    },
  };

  const envRoutingMode = getEnv('TGSYNC_ROUTING_MODE').trim().toLowerCase();
  if (VALID_ROUTING_MODES.has(envRoutingMode)) {
    routing.mode = envRoutingMode;
  } else if (!VALID_ROUTING_MODES.has(String(routing.mode).toLowerCase())) {
    routing.mode = 'auto_topics';
  } else {
    routing.mode = String(routing.mode).toLowerCase();
  }

  const envDefaultThreadId = Number.parseInt(getEnv('TGSYNC_DEFAULT_THREAD_ID'), 10);
  if (Number.isInteger(envDefaultThreadId) && envDefaultThreadId > 0) {
    routing.defaultThreadId = envDefaultThreadId;
  } else if (routing.defaultThreadId != null) {
    const parsedThreadId = Number.parseInt(String(routing.defaultThreadId), 10);
    routing.defaultThreadId = Number.isInteger(parsedThreadId) && parsedThreadId > 0 ? parsedThreadId : null;
  }

  const daemon = {
    engine: 'acp',
    defaultModel: 'flash',
    pollTimeoutSeconds: 4,
    ...(defaultCfg.daemon ?? {}),
    ...(localCfg.daemon ?? {}),
    ...(overrides.daemon ?? {}),
  };
  const envDaemonEngine = getEnv('TGSYNC_DAEMON_ENGINE').trim().toLowerCase();
  if (VALID_DAEMON_ENGINES.has(envDaemonEngine)) {
    daemon.engine = envDaemonEngine;
  } else if (!VALID_DAEMON_ENGINES.has(String(daemon.engine ?? 'acp').toLowerCase())) {
    daemon.engine = 'acp';
  } else {
    daemon.engine = String(daemon.engine).toLowerCase();
  }
  const envDaemonModel = getEnv('TGSYNC_DAEMON_MODEL').trim();
  if (envDaemonModel) {
    daemon.defaultModel = envDaemonModel;
  }
  const parsedPoll = Number.parseInt(String(daemon.pollTimeoutSeconds ?? 4), 10);
  daemon.pollTimeoutSeconds = Number.isInteger(parsedPoll)
    ? Math.min(25, Math.max(1, parsedPoll))
    : 4;

  const acp = {
    enabled: true,
    agyBin: 'agy',
    defaultMode: 'default',
    defaultModel: '',
    defaultThoughtLevel: '',
    verbosity: 'compact',
    sandbox: false,
    projectsRoot: path.dirname(ROOT_DIR),
    defaultWorkspace: ROOT_DIR,
    statusThrottleMs: 1800,
    pollTimeoutSeconds: 10,
    ...(defaultCfg.acp ?? {}),
    ...(localCfg.acp ?? {}),
    ...(overrides.acp ?? {}),
  };
  const envAgyBin = getEnv('TGSYNC_AGY_BIN').trim();
  if (envAgyBin) acp.agyBin = envAgyBin;

  const envAcpMode = getEnv('TGSYNC_ACP_MODE').trim().toLowerCase();
  if (VALID_ACP_MODES.has(envAcpMode)) {
    acp.defaultMode = envAcpMode;
  } else if (!VALID_ACP_MODES.has(String(acp.defaultMode ?? 'default').toLowerCase())) {
    acp.defaultMode = 'default';
  } else {
    acp.defaultMode = String(acp.defaultMode).toLowerCase();
  }

  const envAcpVerbosity = getEnv('TGSYNC_ACP_VERBOSITY').trim().toLowerCase();
  if (VALID_ACP_VERBOSITY.has(envAcpVerbosity)) {
    acp.verbosity = envAcpVerbosity;
  } else if (!VALID_ACP_VERBOSITY.has(String(acp.verbosity ?? 'compact').toLowerCase())) {
    acp.verbosity = 'compact';
  } else {
    acp.verbosity = String(acp.verbosity).toLowerCase();
  }

  const envAcpModel = getEnv('TGSYNC_ACP_MODEL').trim();
  if (envAcpModel) acp.defaultModel = envAcpModel;
  const envAcpThought = getEnv('TGSYNC_ACP_THOUGHT_LEVEL').trim().toLowerCase();
  if (envAcpThought) acp.defaultThoughtLevel = envAcpThought;
  const envProjectsRoot = getEnv('TGSYNC_PROJECTS_ROOT').trim();
  if (envProjectsRoot) acp.projectsRoot = envProjectsRoot;
  if (!acp.projectsRoot) acp.projectsRoot = path.dirname(ROOT_DIR);
  const envDefaultWs = getEnv('TGSYNC_DEFAULT_WORKSPACE').trim();
  if (envDefaultWs) acp.defaultWorkspace = envDefaultWs;
  if (!acp.defaultWorkspace) acp.defaultWorkspace = ROOT_DIR;
  const envAcpSandbox = getEnv('TGSYNC_ACP_SANDBOX').trim().toLowerCase();
  if (envAcpSandbox === 'true' || envAcpSandbox === '1') acp.sandbox = true;
  else if (envAcpSandbox === 'false' || envAcpSandbox === '0') acp.sandbox = false;

  const parsedAcpPoll = Number.parseInt(String(acp.pollTimeoutSeconds ?? 10), 10);
  acp.pollTimeoutSeconds = Number.isInteger(parsedAcpPoll)
    ? Math.min(25, Math.max(1, parsedAcpPoll))
    : 10;
  const parsedThrottle = Number.parseInt(String(acp.statusThrottleMs ?? 1800), 10);
  acp.statusThrottleMs = Number.isInteger(parsedThrottle)
    ? Math.min(10_000, Math.max(250, parsedThrottle))
    : 1800;

  return {
    version: APP_VERSION,
    rootDir: overrides.rootDir ?? ROOT_DIR,
    stateDir: overrides.stateDir ?? STATE_DIR,
    botToken,
    chatId,
    allowedUserIds,
    timeoutSeconds,
    hookTimeoutSeconds,
    onTimeout,
    acp,
    daemon,
    routing,
    stream,
    triggers,
    riskyCommandPatterns: localCfg.riskyCommandPatterns ?? defaultCfg.riskyCommandPatterns ?? [],
    sensitiveFilePatterns: localCfg.sensitiveFilePatterns ?? defaultCfg.sensitiveFilePatterns ?? [],
    neverGrantCommandBinaries: localCfg.neverGrantCommandBinaries ?? defaultCfg.neverGrantCommandBinaries ?? [],
    permanentAllowedPrefixes: localCfg.permanentAllowedPrefixes ?? defaultCfg.permanentAllowedPrefixes ?? [],
    permanentAllowedPaths: localCfg.permanentAllowedPaths ?? defaultCfg.permanentAllowedPaths ?? [],
  };
}

export function loadGrants(grantsFile = GRANTS_FILE) {
  const data = readJsonSafe(grantsFile, { sessions: {}, permanentPrefixes: [], permanentPaths: [] });
  return {
    sessions: data.sessions && typeof data.sessions === 'object' ? data.sessions : {},
    permanentPrefixes: Array.isArray(data.permanentPrefixes) ? data.permanentPrefixes : [],
    permanentPaths: Array.isArray(data.permanentPaths) ? data.permanentPaths : [],
  };
}

export function saveGrant(grant, { conversationId, grantsFile = GRANTS_FILE } = {}) {
  const dir = path.dirname(grantsFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const current = loadGrants(grantsFile);

  // Prune sessions older than 7 days
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const [cid, entry] of Object.entries(current.sessions)) {
    if ((entry?.updatedAt ?? 0) < cutoff) {
      delete current.sessions[cid];
    }
  }

  if (grant.scope === 'session' && conversationId) {
    const sess = current.sessions[conversationId] ?? { prefixes: [], paths: [], updatedAt: Date.now() };
    sess.updatedAt = Date.now();
    if (grant.type === 'prefix' && grant.value && !sess.prefixes.includes(grant.value)) {
      sess.prefixes.push(grant.value);
    }
    if (grant.type === 'path' && grant.value && !sess.paths.includes(grant.value)) {
      sess.paths.push(grant.value);
    }
    current.sessions[conversationId] = sess;
  } else if (grant.scope === 'permanent') {
    if (grant.type === 'prefix' && grant.value && !current.permanentPrefixes.includes(grant.value)) {
      current.permanentPrefixes.push(grant.value);
    }
    if (grant.type === 'path' && grant.value && !current.permanentPaths.includes(grant.value)) {
      current.permanentPaths.push(grant.value);
    }
  }

  const tmp = `${grantsFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, grantsFile);
  return current;
}
