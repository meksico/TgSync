import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT_DIR } from '../src/config.mjs';
import { inspectHookStatus, installHook, uninstallHook } from '../src/installer.mjs';

function runHookProcess(stdinJson, extraArgs = [], env = {}) {
  const hookScript = path.join(ROOT_DIR, 'src', 'hook.mjs');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookScript, ...extraArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        TGSYNC_ACP_MANAGED: '',
        TELEGRAM_BOT_TOKEN: '',
        TELEGRAM_CHAT_ID: '',
        ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.write(typeof stdinJson === 'string' ? stdinJson : JSON.stringify(stdinJson));
    child.stdin.end();
  });
}

test('installer merges non-destructively into existing hooks.json, creates backup, and uninstalls cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-install-'));
  try {
    const hooksFile = path.join(tmpDir, 'hooks.json');
    const preexisting = {
      'existing-linter': {
        PostToolUse: [
          {
            matcher: 'write_file',
            hooks: [{ type: 'command', command: 'npm run lint', timeout: 15 }],
          },
        ],
      },
    };
    fs.writeFileSync(hooksFile, JSON.stringify(preexisting, null, 2));

    const installRes = installHook({ hooksFile, timeoutSeconds: 300 });
    assert.ok(installRes.backupFile && fs.existsSync(installRes.backupFile));

    const status = inspectHookStatus(hooksFile);
    assert.equal(status.installed, true);
    assert.equal(status.enabled, true);
    assert.deepEqual(status.events, [
      'SessionStart',
      'PreInvocation',
      'PreToolUse',
      'PostToolUse',
      'PostInvocation',
      'Stop',
    ]);

    const merged = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
    assert.deepEqual(merged['existing-linter'], preexisting['existing-linter']);
    // Flat event arrays (no matcher/hooks wrapper)
    for (const flatEvent of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) {
      assert.equal(merged.tgsync[flatEvent].length, 1);
      assert.equal(merged.tgsync[flatEvent][0].type, 'command');
      assert.ok(merged.tgsync[flatEvent][0].command.includes(`--event ${flatEvent}`));
    }
    // Grouped matcher event arrays
    assert.equal(merged.tgsync.PreToolUse[0].matcher, '.*');
    assert.equal(merged.tgsync.PreToolUse[0].hooks[0].timeout, 300);
    assert.ok(merged.tgsync.PreToolUse[0].hooks[0].command.includes('--event PreToolUse'));
    assert.equal(merged.tgsync.PostToolUse[0].matcher, '.*');
    assert.ok(merged.tgsync.PostToolUse[0].hooks[0].command.includes('--event PostToolUse'));

    const uninstallRes = uninstallHook({ hooksFile });
    assert.equal(uninstallRes.removed, true);

    const afterUninstall = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
    assert.equal('tgsync' in afterUninstall, false);
    assert.deepEqual(afterUninstall['existing-linter'], preexisting['existing-linter']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hook.mjs subprocess outputs strict protojson-compatible single JSON object on stdout', async () => {
  // 1. Safe call -> {"decision":"allow"}
  const safeRes = await runHookProcess({
    conversationId: 'c1',
    workspacePaths: [ROOT_DIR],
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'ls -la', BypassSandbox: false },
    },
  });
  assert.equal(safeRes.code, 0);
  assert.deepEqual(JSON.parse(safeRes.stdout.trim()), { decision: 'allow' });

  // 2. Risky call when credentials missing -> falls back cleanly to {"decision":"force_ask"}
  const riskyRes = await runHookProcess({
    conversationId: 'c1',
    workspacePaths: [ROOT_DIR],
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'rm -rf ./build', BypassSandbox: false },
    },
  });
  assert.equal(riskyRes.code, 0);
  assert.deepEqual(JSON.parse(riskyRes.stdout.trim()), { decision: 'force_ask' });

  // 3. Lifecycle streaming events output exact protojson-compatible responses
  for (const ev of ['SessionStart', 'PreInvocation', 'PostToolUse', 'PostInvocation']) {
    const res = await runHookProcess({ conversationId: 'c1' }, ['--event', ev]);
    assert.equal(res.code, 0);
    assert.deepEqual(JSON.parse(res.stdout.trim()), {});
  }

  const stopRes = await runHookProcess({ conversationId: 'c1', terminationReason: 'NO_TOOL_CALL' }, ['--event', 'Stop']);
  assert.equal(stopRes.code, 0);
  assert.deepEqual(JSON.parse(stopRes.stdout.trim()), { decision: 'stop' });
});
