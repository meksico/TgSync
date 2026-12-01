import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT_DIR } from './config.mjs';

export const SYSTEMD_SERVICE_NAME = 'tgsync.service';

export function getSystemdUnitPath(homeDir = os.homedir()) {
  return path.join(homeDir, '.config', 'systemd', 'user', SYSTEMD_SERVICE_NAME);
}

export function resolveExecutable(binName = 'agy', execImpl = execFileSync) {
  try {
    const out = execImpl('which', [binName], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return String(out ?? '').trim();
  } catch {
    return '';
  }
}

export function buildServicePath({ nodePath = process.execPath, agyPath = '', currentPath = process.env.PATH || '' } = {}) {
  const dirs = [];
  const addDir = (d) => {
    if (d && !dirs.includes(d)) dirs.push(d);
  };
  if (nodePath) addDir(path.dirname(nodePath));
  if (agyPath) addDir(path.dirname(agyPath));
  for (const part of String(currentPath).split(':')) {
    if (part) addDir(part);
  }
  addDir('/usr/local/bin');
  addDir('/usr/bin');
  addDir('/bin');
  return dirs.join(':');
}

export function generateSystemdUnit({
  rootDir = ROOT_DIR,
  nodePath = process.execPath,
  agyPath = '',
  envPath = '',
} = {}) {
  const servicePath = envPath || buildServicePath({ nodePath, agyPath });
  const entry = path.join(rootDir, 'bin', 'tgsync.mjs');
  return [
    '[Unit]',
    'Description=TgSync ACP-First Telegram Host for Google Antigravity',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${rootDir}`,
    `Environment="PATH=${servicePath}"`,
    'Environment="TGSYNC_DAEMON_ENGINE=acp"',
    `ExecStart=${nodePath} ${entry} daemon`,
    'Restart=always',
    'RestartSec=3',
    'StandardOutput=journal',
    'StandardError=journal',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function buildSystemctlEnv(env = process.env) {
  if (env.XDG_RUNTIME_DIR || typeof process.getuid !== 'function') {
    return env;
  }
  const candidate = `/run/user/${process.getuid()}`;
  if (fs.existsSync(path.join(candidate, 'bus'))) {
    return { ...env, XDG_RUNTIME_DIR: candidate };
  }
  return env;
}

export function installSystemdService({
  rootDir = ROOT_DIR,
  nodePath = process.execPath,
  agyBin = 'agy',
  homeDir = os.homedir(),
  execImpl = execFileSync,
  enableNow = true,
} = {}) {
  if (process.platform !== 'linux') {
    throw new Error(`systemd --user service installation is supported on Linux (current platform: ${process.platform})`);
  }

  const agyPath = resolveExecutable(agyBin, execImpl);
  const unitPath = getSystemdUnitPath(homeDir);
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  const content = generateSystemdUnit({ rootDir, nodePath, agyPath });
  fs.writeFileSync(unitPath, content, { mode: 0o644 });

  let systemctlActive = false;
  let systemctlError = '';
  if (enableNow) {
    const sysEnv = buildSystemctlEnv();
    try {
      execImpl('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe', env: sysEnv });
      execImpl('systemctl', ['--user', 'enable', '--now', SYSTEMD_SERVICE_NAME], { stdio: 'pipe', env: sysEnv });
      systemctlActive = true;
    } catch (err) {
      systemctlError = String(err?.stderr?.toString?.() || err?.message || err).trim();
    }
  }

  return {
    unitPath,
    agyPath,
    systemctlActive,
    systemctlError,
  };
}

export function uninstallSystemdService({
  homeDir = os.homedir(),
  execImpl = execFileSync,
} = {}) {
  const unitPath = getSystemdUnitPath(homeDir);
  const sysEnv = buildSystemctlEnv();
  if (process.platform === 'linux') {
    try {
      execImpl('systemctl', ['--user', 'disable', '--now', SYSTEMD_SERVICE_NAME], { stdio: 'pipe', env: sysEnv });
    } catch {
      // Ignore if not loaded
    }
  }
  let removed = false;
  if (fs.existsSync(unitPath)) {
    fs.unlinkSync(unitPath);
    removed = true;
  }
  if (process.platform === 'linux') {
    try {
      execImpl('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe', env: sysEnv });
    } catch {
      // Ignore
    }
  }
  return { unitPath, removed };
}

export function inspectSystemdService({
  homeDir = os.homedir(),
  execImpl = execFileSync,
} = {}) {
  const unitPath = getSystemdUnitPath(homeDir);
  const installed = fs.existsSync(unitPath);
  if (!installed || process.platform !== 'linux') {
    return { installed, active: false, state: installed ? 'installed' : 'not_installed', unitPath };
  }
  try {
    const out = execImpl('systemctl', ['--user', 'is-active', SYSTEMD_SERVICE_NAME], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildSystemctlEnv(),
    });
    const state = String(out ?? '').trim();
    return { installed: true, active: state === 'active', state, unitPath };
  } catch (err) {
    const out = String(err?.stdout?.toString?.() || '').trim();
    return { installed: true, active: false, state: out || 'inactive', unitPath };
  }
}
