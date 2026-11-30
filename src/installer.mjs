import fs from 'node:fs';
import path from 'node:path';
import { GLOBAL_HOOKS_FILE, ROOT_DIR } from './config.mjs';

export const HOOK_GROUP_NAME = 'tgsync';
export const LIFECYCLE_EVENTS = [
  'SessionStart',
  'PreInvocation',
  'PreToolUse',
  'PostToolUse',
  'PostInvocation',
  'Stop',
];

export function buildHookCommand({
  nodePath = process.execPath,
  hookScriptPath = path.join(ROOT_DIR, 'src', 'hook.mjs'),
  event = '',
} = {}) {
  const quoteIfNeeded = (p) => (/\s/.test(p) ? `"${p}"` : p);
  const base = `${quoteIfNeeded(nodePath)} ${quoteIfNeeded(hookScriptPath)}`;
  return event ? `${base} --event ${event}` : base;
}

export function buildTgSyncHookGroup({
  timeoutSeconds = 300,
  nodePath = process.execPath,
  hookScriptPath = path.join(ROOT_DIR, 'src', 'hook.mjs'),
} = {}) {
  return {
    enabled: true,
    SessionStart: [
      {
        type: 'command',
        command: buildHookCommand({ nodePath, hookScriptPath, event: 'SessionStart' }),
        timeout: 15,
      },
    ],
    PreInvocation: [
      {
        type: 'command',
        command: buildHookCommand({ nodePath, hookScriptPath, event: 'PreInvocation' }),
        timeout: 15,
      },
    ],
    PreToolUse: [
      {
        matcher: '.*',
        hooks: [
          {
            type: 'command',
            command: buildHookCommand({ nodePath, hookScriptPath, event: 'PreToolUse' }),
            timeout: timeoutSeconds,
          },
        ],
      },
    ],
    PostToolUse: [
      {
        matcher: '.*',
        hooks: [
          {
            type: 'command',
            command: buildHookCommand({ nodePath, hookScriptPath, event: 'PostToolUse' }),
            timeout: 15,
          },
        ],
      },
    ],
    PostInvocation: [
      {
        type: 'command',
        command: buildHookCommand({ nodePath, hookScriptPath, event: 'PostInvocation' }),
        timeout: 15,
      },
    ],
    Stop: [
      {
        type: 'command',
        command: buildHookCommand({ nodePath, hookScriptPath, event: 'Stop' }),
        timeout: 20,
      },
    ],
  };
}

export function resolveHooksTarget({ global = true, workspacePath = null, customHooksFile = null } = {}) {
  if (customHooksFile) return path.resolve(customHooksFile);
  if (workspacePath) {
    return path.join(path.resolve(workspacePath), '.agents', 'hooks.json');
  }
  if (global) return GLOBAL_HOOKS_FILE;
  throw new Error('Must specify either global, workspacePath, or customHooksFile');
}

export function installHook({
  hooksFile = GLOBAL_HOOKS_FILE,
  timeoutSeconds = 300,
  nodePath = process.execPath,
  hookScriptPath = path.join(ROOT_DIR, 'src', 'hook.mjs'),
} = {}) {
  const dir = path.dirname(hooksFile);
  fs.mkdirSync(dir, { recursive: true });

  let existing = {};
  let backupFile = null;

  if (fs.existsSync(hooksFile)) {
    const raw = fs.readFileSync(hooksFile, 'utf8').trim();
    if (raw) {
      try {
        existing = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Existing ${hooksFile} contains invalid JSON: ${err.message}`);
      }
      if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
        throw new Error(`Existing ${hooksFile} root must be a JSON object`);
      }
      backupFile = `${hooksFile}.bak`;
      fs.writeFileSync(backupFile, raw + '\n', { mode: 0o600 });
    }
  }

  existing[HOOK_GROUP_NAME] = buildTgSyncHookGroup({
    timeoutSeconds,
    nodePath,
    hookScriptPath,
  });

  fs.writeFileSync(hooksFile, `${JSON.stringify(existing, null, 2)}\n`);
  return { hooksFile, backupFile, group: existing[HOOK_GROUP_NAME] };
}

export function uninstallHook({ hooksFile = GLOBAL_HOOKS_FILE } = {}) {
  if (!fs.existsSync(hooksFile)) {
    return { hooksFile, removed: false, reason: 'File does not exist' };
  }

  const raw = fs.readFileSync(hooksFile, 'utf8').trim();
  if (!raw) {
    return { hooksFile, removed: false, reason: 'File is empty' };
  }

  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || !(HOOK_GROUP_NAME in parsed)) {
    return { hooksFile, removed: false, reason: 'tgsync hook group not present' };
  }

  delete parsed[HOOK_GROUP_NAME];
  fs.writeFileSync(hooksFile, `${JSON.stringify(parsed, null, 2)}\n`);
  return { hooksFile, removed: true };
}

export function inspectHookStatus(hooksFile = GLOBAL_HOOKS_FILE) {
  if (!fs.existsSync(hooksFile)) {
    return { exists: false, installed: false, enabled: false, hooksFile };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
    const group = parsed?.[HOOK_GROUP_NAME];
    if (!group) {
      return { exists: true, installed: false, enabled: false, events: [], hooksFile };
    }
    const events = LIFECYCLE_EVENTS.filter((ev) => Array.isArray(group[ev]) && group[ev].length > 0);
    return {
      exists: true,
      installed: true,
      enabled: group.enabled !== false,
      events,
      group,
      hooksFile,
    };
  } catch (err) {
    return { exists: true, installed: false, enabled: false, error: err.message, hooksFile };
  }
}
