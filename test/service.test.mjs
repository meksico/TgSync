import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  discoverWorkspaces,
  getTopicBinding,
  resolveWorkspaceInput,
  upsertTopicBinding,
} from '../src/session-store.mjs';
import {
  buildServicePath,
  generateSystemdUnit,
  inspectSystemdService,
  installSystemdService,
  uninstallSystemdService,
} from '../src/service.mjs';

test('session-store persists topic bindings and discovers/resolves workspaces', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-store-'));
  const projectsRoot = path.join(tmpDir, 'projects');
  const alphaDir = path.join(projectsRoot, 'AlphaApp');
  const betaDir = path.join(projectsRoot, 'BetaApi');
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(alphaDir, { recursive: true });
  fs.mkdirSync(betaDir, { recursive: true });

  try {
    const saved = upsertTopicBinding(
      '-100123',
      42,
      { sessionId: 'sid-1', cwd: alphaDir, mode: 'default' },
      stateDir
    );
    assert.equal(saved.projectName, 'AlphaApp');
    const loaded = getTopicBinding('-100123', 42, stateDir);
    assert.equal(loaded.sessionId, 'sid-1');
    assert.equal(loaded.cwd, alphaDir);

    const cfg = { acp: { projectsRoot, defaultWorkspace: alphaDir }, routing: { projects: {} } };
    const found = discoverWorkspaces(cfg);
    assert.deepEqual(
      found.map((w) => w.name),
      ['AlphaApp', 'BetaApi']
    );

    assert.equal(resolveWorkspaceInput('betaapi', cfg)?.name, 'BetaApi');
    assert.equal(resolveWorkspaceInput(alphaDir, cfg)?.name, 'AlphaApp');
    assert.equal(resolveWorkspaceInput('does-not-exist', cfg), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('service.mjs generates valid systemd unit and installs/inspects/uninstalls cleanly', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-svc-'));
  try {
    const svcPath = buildServicePath({
      nodePath: '/usr/bin/node',
      agyPath: '/home/dev/.local/bin/agy',
      currentPath: '/usr/bin:/bin',
    });
    assert.ok(svcPath.includes('/home/dev/.local/bin'));
    assert.ok(svcPath.includes('/usr/bin'));

    const unit = generateSystemdUnit({
      rootDir: '/home/dev/projects/TgSync',
      nodePath: '/usr/bin/node',
      agyPath: '/home/dev/.local/bin/agy',
    });
    assert.ok(unit.includes('ExecStart=/usr/bin/node /home/dev/projects/TgSync/bin/tgsync.mjs daemon'));
    assert.ok(unit.includes('Environment="TGSYNC_DAEMON_ENGINE=acp"'));
    assert.ok(unit.includes('Restart=always'));

    const execCalls = [];
    const mockExec = (cmd, args) => {
      execCalls.push([cmd, ...args]);
      if (cmd === 'which') return '/usr/local/bin/agy\n';
      if (args.includes('is-active')) return 'active\n';
      return '';
    };

    if (process.platform === 'linux') {
      const installed = installSystemdService({
        rootDir: '/home/dev/projects/TgSync',
        homeDir: tmpHome,
        execImpl: mockExec,
      });
      assert.equal(installed.systemctlActive, true);
      assert.ok(fs.existsSync(installed.unitPath));

      const status = inspectSystemdService({ homeDir: tmpHome, execImpl: mockExec });
      assert.equal(status.installed, true);
      assert.equal(status.active, true);

      const removed = uninstallSystemdService({ homeDir: tmpHome, execImpl: mockExec });
      assert.equal(removed.removed, true);
      assert.equal(fs.existsSync(installed.unitPath), false);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
