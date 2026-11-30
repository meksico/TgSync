import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConversationClient, isLoopbackAddress } from '../src/antigravity.mjs';
import { processUpdates } from '../src/broker.mjs';
import { handleIncomingPromptMessage, makePromptTitle, runDaemon } from '../src/daemon.mjs';
import {
  captureRuntimeFromEnv,
  loadRuntimeState,
  readDaemonStatus,
  recordAntigravityRuntime,
  removeDaemonPid,
  resolveProjectForTelegramMessage,
  writeDaemonPid,
} from '../src/runtime.mjs';

test('isLoopbackAddress allows loopback hosts and rejects remote hosts', () => {
  assert.equal(isLoopbackAddress('127.0.0.1:41234'), true);
  assert.equal(isLoopbackAddress('localhost:8080'), true);
  assert.equal(isLoopbackAddress('[::1]:8080'), true);

  assert.equal(isLoopbackAddress('evil.com:443'), false);
  assert.equal(isLoopbackAddress('192.168.1.5:8080'), false);
  assert.equal(isLoopbackAddress('https://127.0.0.1:443'), false);
  assert.equal(isLoopbackAddress('127.0.0.1:443/path'), false);
  assert.equal(isLoopbackAddress(''), false);
});

test('recordAntigravityRuntime persists credentials & topic mappings without wiping existing values', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-runtime-'));
  try {
    await recordAntigravityRuntime({
      payload: { conversationId: 'conv-1', workspacePaths: ['/Users/dev/Alpha'] },
      target: { chatId: '-100123', messageThreadId: 42 },
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:50051',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'proj-alpha',
      },
      stateDir: tmpState,
    });

    // Second call without LS env vars must preserve lsAddress & csrfToken
    await recordAntigravityRuntime({
      payload: { conversationId: 'conv-2', workspacePaths: ['/Users/dev/Beta'] },
      target: { chatId: '-100123', messageThreadId: 99 },
      env: {
        ANTIGRAVITY_PROJECT_ID: 'proj-beta',
      },
      stateDir: tmpState,
    });

    const state = loadRuntimeState(path.join(tmpState, 'runtime.json'));
    assert.equal(state.lsAddress, '127.0.0.1:50051');
    assert.equal(state.csrfToken, 'csrf-secret');

    const alpha = resolveProjectForTelegramMessage({
      chatId: '-100123',
      messageThreadId: 42,
      stateDir: tmpState,
    });
    assert.equal(alpha.projectName, 'Alpha');
    assert.equal(alpha.projectId, 'proj-alpha');
    assert.equal(alpha.lastConversationId, 'conv-1');

    const beta = resolveProjectForTelegramMessage({
      chatId: '-100123',
      messageThreadId: 99,
      stateDir: tmpState,
    });
    assert.equal(beta.projectName, 'Beta');
    assert.equal(beta.projectId, 'proj-beta');
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('createConversationClient sends Connect HTTP+JSON headers and CreateConversation payload', async () => {
  let capturedRequest = null;
  const mockFetch = async (url, opts) => {
    capturedRequest = { url, opts };
    return new Response(
      JSON.stringify({ conversation: { id: 'conv-created-123' } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  assert.throws(() => createConversationClient({ lsAddress: 'evil.com:443', csrfToken: 'tok', fetchImpl: mockFetch }), /non-loopback/);

  const client = createConversationClient({
    lsAddress: '127.0.0.1:51234',
    csrfToken: 'tok-xyz',
    fetchImpl: mockFetch,
  });

  const res = await client.createConversation({
    projectId: 'proj-1',
    title: makePromptTitle('Run tests and fix failures'),
    model: 'flash',
    tags: ['tgsync'],
    promptText: 'Run tests and fix failures',
  });

  assert.equal(res.conversation.id, 'conv-created-123');
  assert.equal(capturedRequest.url, 'http://127.0.0.1:51234/product.v1.ConversationService/CreateConversation');
  assert.equal(capturedRequest.opts.headers['Connect-Protocol-Version'], '1');
  assert.equal(capturedRequest.opts.headers['x-antigravity-csrf-token'], 'tok-xyz');
  const body = JSON.parse(capturedRequest.opts.body);
  assert.equal(body.projectId, 'proj-1');
  assert.deepEqual(body.prompt, [{ text: 'Run tests and fix failures' }]);
});

test('handleIncomingPromptMessage enforces auth, ignores /start & bots, handles missing runtime/unmapped topic, and routes valid Topic prompts', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-daemon-'));
  try {
    const sent = [];
    const tgClient = {
      async sendMessage(msg) {
        sent.push(msg);
        return { message_id: sent.length };
      },
    };
    const createdCalls = [];
    const createAgClient = ({ lsAddress, csrfToken }) => ({
      async createConversation(payload) {
        createdCalls.push({ lsAddress, csrfToken, payload });
        return { conversation: { id: 'abcdef12-3456-7890' } };
      },
    });

    const baseConfig = {
      stateDir: tmpState,
      chatId: '-100123',
      allowedUserIds: ['423098794'],
      daemon: { defaultModel: 'flash', pollTimeoutSeconds: 4 },
      routing: { mode: 'auto_topics', projects: {} },
    };

    // 1. Ignores bot messages & /start
    assert.equal(
      (await handleIncomingPromptMessage({ from: { id: 1, is_bot: true }, chat: { id: -100123, type: 'supergroup' }, text: 'hi' }, { config: baseConfig, tgClient, createAgClient })).reason,
      'bot'
    );
    assert.equal(
      (await handleIncomingPromptMessage({ from: { id: 423098794 }, chat: { id: -100123, type: 'supergroup' }, text: '/start@MyBot' }, { config: baseConfig, tgClient, createAgClient })).reason,
      'ignored'
    );

    // 2. Rejects unauthorized group sender and empty allowedUserIds in group
    assert.equal(
      (await handleIncomingPromptMessage({ from: { id: 999999 }, chat: { id: -100123, type: 'supergroup' }, message_thread_id: 42, text: 'hack' }, { config: baseConfig, tgClient, createAgClient })).reason,
      'unauthorized'
    );
    assert.equal(
      (await handleIncomingPromptMessage({ from: { id: 423098794 }, chat: { id: -100123, type: 'supergroup' }, message_thread_id: 42, text: 'hi' }, { config: { ...baseConfig, allowedUserIds: [] }, tgClient, createAgClient })).reason,
      'unauthorized'
    );

    // 3. Missing runtime endpoint -> replies cleanly in topic
    const missingRt = await handleIncomingPromptMessage(
      { from: { id: 423098794 }, chat: { id: -100123, type: 'supergroup' }, message_thread_id: 42, text: 'Check status' },
      { config: baseConfig, tgClient, createAgClient, env: {} }
    );
    assert.equal(missingRt.reason, 'missing_runtime');
    assert.equal(sent.at(-1).messageThreadId, 42);
    assert.ok(sent.at(-1).html.includes('runtime not captured'));

    // 4. Record runtime for thread 42, test unmapped thread 77 first
    await recordAntigravityRuntime({
      payload: { conversationId: 'c1', workspacePaths: ['/Users/dev/TgSync'] },
      target: { chatId: '-100123', messageThreadId: 42 },
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:50055',
        ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
        ANTIGRAVITY_PROJECT_ID: 'proj-tgsync',
      },
      stateDir: tmpState,
    });

    const unmapped = await handleIncomingPromptMessage(
      { from: { id: 423098794 }, chat: { id: -100123, type: 'supergroup' }, message_thread_id: 77, text: 'Hello unmapped' },
      { config: baseConfig, tgClient, createAgClient, env: {} }
    );
    assert.equal(unmapped.reason, 'unmapped_topic');
    assert.equal(sent.at(-1).messageThreadId, 77);

    // 5. Valid authorized prompt in mapped Topic 42 -> creates conversation with proj-tgsync
    const ok = await handleIncomingPromptMessage(
      { from: { id: 423098794 }, chat: { id: -100123, type: 'supergroup' }, message_thread_id: 42, text: 'Fix lint warnings in routing.mjs' },
      { config: baseConfig, tgClient, createAgClient, env: {} }
    );
    assert.equal(ok.handled, true);
    assert.equal(ok.conversationId, 'abcdef12-3456-7890');
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0].payload.projectId, 'proj-tgsync');
    assert.equal(sent.at(-1).messageThreadId, 42);
    assert.ok(sent.at(-1).html.includes('Started in Antigravity'));
    assert.ok(sent.at(-1).html.includes('abcdef12'));
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('processUpdates marks confirmation-card reply update_id as handled so daemon skips creating a new conversation', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-coop-'));
  try {
    const pendingDir = path.join(tmpState, 'pending');
    const responsesDir = path.join(tmpState, 'responses');
    fs.mkdirSync(pendingDir, { recursive: true });
    fs.mkdirSync(responsesDir, { recursive: true });

    fs.writeFileSync(
      path.join(pendingDir, 'req123.json'),
      JSON.stringify({
        requestId: 'req123',
        chatId: '-100123',
        messageThreadId: 42,
        messageId: 500,
        evaluation: { reasons: [{ label: 'Unsandboxed' }], details: { kind: 'command', toolName: 'run_command', commandLine: 'npm test', workspacePaths: ['/ws/TgSync'] } },
      })
    );

    const updates = [
      {
        update_id: 9001,
        message: {
          message_id: 501,
          from: { id: 423098794 },
          chat: { id: -100123, type: 'supergroup' },
          message_thread_id: 42,
          reply_to_message: { message_id: 500 },
          text: 'Use pnpm instead',
        },
      },
      {
        update_id: 9002,
        message: {
          message_id: 502,
          from: { id: 423098794 },
          chat: { id: -100123, type: 'supergroup' },
          message_thread_id: 42,
          text: 'Start a brand new task',
        },
      },
    ];

    const tgClient = {
      async editMessageText() {
        return { message_id: 500 };
      },
    };

    const { handledUpdateIds } = await processUpdates(updates, {
      pendingDir,
      responsesDir,
      grantsFile: path.join(tmpState, 'grants.json'),
      stateDir: tmpState,
      config: { chatId: '-100123', allowedUserIds: ['423098794'] },
      tgClient,
    });

    assert.equal(handledUpdateIds.has(9001), true);
    assert.equal(handledUpdateIds.has(9002), false);
    const resolution = JSON.parse(fs.readFileSync(path.join(responsesDir, 'req123.json'), 'utf8'));
    assert.equal(resolution.outcome, 'deny');
    assert.equal(resolution.customReason, 'Use pnpm instead');
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('captureRuntimeFromEnv backfills hook-recorded projects and subsequent hooks inherit projectId', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-capture-'));
  try {
    // 1. Hook runs first without ANTIGRAVITY_LS_ADDRESS / CSRF_TOKEN / PROJECT_ID (real Antigravity hook behavior)
    await recordAntigravityRuntime({
      payload: { conversationId: 'conv-hook-1', workspacePaths: ['/home/dev/projects/TgSync'] },
      target: { chatId: '-5451648606', messageThreadId: null },
      env: {},
      stateDir: tmpState,
    });

    let before = loadRuntimeState(path.join(tmpState, 'runtime.json'));
    assert.equal(before.lsAddress, '');
    assert.equal(before.projects['-5451648606::root'].projectId, '');

    // 2. Rejects missing env & non-loopback addresses
    const missing = await captureRuntimeFromEnv({ env: {}, stateDir: tmpState });
    assert.equal(missing.captured, false);
    assert.equal(missing.reason, 'missing_env');

    const badHost = await captureRuntimeFromEnv({
      env: { ANTIGRAVITY_LS_ADDRESS: 'evil.example:443', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      stateDir: tmpState,
    });
    assert.equal(badHost.captured, false);
    assert.equal(badHost.reason, 'non_loopback');

    // 3. Capturing from Antigravity shell persists credentials and backfills existing project entry
    const res = await captureRuntimeFromEnv({
      env: {
        ANTIGRAVITY_LS_ADDRESS: 'localhost:46065',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-live',
        ANTIGRAVITY_PROJECT_ID: 'default-cli-project',
      },
      workspacePath: '/home/dev/projects/TgSync',
      stateDir: tmpState,
    });
    assert.equal(res.captured, true);
    assert.equal(res.lsAddress, 'localhost:46065');
    assert.equal(res.projectId, 'default-cli-project');

    const afterCapture = loadRuntimeState(path.join(tmpState, 'runtime.json'));
    assert.equal(afterCapture.lsAddress, 'localhost:46065');
    assert.equal(afterCapture.csrfToken, 'csrf-live');
    assert.equal(afterCapture.projects['-5451648606::root'].projectId, 'default-cli-project');

    // 4. Subsequent hook in a new thread inherits projectId from workspaceProjects without wiping LS credentials
    await recordAntigravityRuntime({
      payload: { conversationId: 'conv-hook-2', workspacePaths: ['/home/dev/projects/TgSync'] },
      target: { chatId: '-100999', messageThreadId: 55 },
      env: {},
      stateDir: tmpState,
    });

    const afterSecondHook = loadRuntimeState(path.join(tmpState, 'runtime.json'));
    assert.equal(afterSecondHook.lsAddress, 'localhost:46065');
    assert.equal(afterSecondHook.csrfToken, 'csrf-live');
    assert.equal(afterSecondHook.projects['-100999::55'].projectId, 'default-cli-project');
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('writeDaemonPid, readDaemonStatus, and runDaemon auto-capture runtime and clean up pid file', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-pid-'));
  try {
    const pidFile = path.join(tmpState, 'daemon.pid');
    assert.equal(readDaemonStatus(pidFile).running, false);

    // Live PID (current process)
    writeDaemonPid({ pid: process.pid, lsAddress: 'localhost:46065', model: 'flash' }, pidFile);
    const live = readDaemonStatus(pidFile);
    assert.equal(live.running, true);
    assert.equal(live.pid, process.pid);
    assert.equal(live.lsAddress, 'localhost:46065');

    // Clean removal
    removeDaemonPid(process.pid, pidFile);
    assert.equal(readDaemonStatus(pidFile).running, false);

    // Stale PID detection
    writeDaemonPid({ pid: 99999999, lsAddress: 'localhost:46065', model: 'flash' }, pidFile);
    const stale = readDaemonStatus(pidFile);
    assert.equal(stale.running, false);
    assert.equal(stale.stalePid, 99999999);

    // runDaemon auto-captures env on startup and cleans up daemon.pid on abort
    const ac = new AbortController();
    ac.abort();
    const tgClient = {
      async getUpdates() {
        return [];
      },
    };
    await runDaemon(
      {
        botToken: 'test-token',
        chatId: '-5451648606',
        stateDir: tmpState,
        daemon: { defaultModel: 'flash', pollTimeoutSeconds: 1 },
        routing: { mode: 'auto_topics', projects: {} },
      },
      {
        tgClient,
        signal: ac.signal,
        workspacePath: '/home/dev/projects/TgSync',
        env: {
          ANTIGRAVITY_LS_ADDRESS: 'localhost:46065',
          ANTIGRAVITY_CSRF_TOKEN: 'csrf-from-daemon',
          ANTIGRAVITY_PROJECT_ID: 'default-cli-project',
        },
      }
    );

    const rt = loadRuntimeState(path.join(tmpState, 'runtime.json'));
    assert.equal(rt.lsAddress, 'localhost:46065');
    assert.equal(rt.csrfToken, 'csrf-from-daemon');
    assert.equal(rt.projects['-5451648606::root'].projectId, 'default-cli-project');
    assert.equal(readDaemonStatus(pidFile).running, false);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('handleIncomingPromptMessage appends capture-runtime hint when Antigravity LS endpoint is stale', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-stale-'));
  try {
    await recordAntigravityRuntime({
      payload: { conversationId: 'c1', workspacePaths: ['/home/dev/projects/TgSync'] },
      target: { chatId: '-5451648606', messageThreadId: null },
      env: {
        ANTIGRAVITY_LS_ADDRESS: 'localhost:46065',
        ANTIGRAVITY_CSRF_TOKEN: 'old-csrf',
        ANTIGRAVITY_PROJECT_ID: 'default-cli-project',
      },
      stateDir: tmpState,
    });

    const sent = [];
    const tgClient = {
      async sendMessage(msg) {
        sent.push(msg);
        return { message_id: 1 };
      },
    };
    const createAgClient = () => ({
      async createConversation() {
        throw new Error('fetch failed');
      },
    });

    const res = await handleIncomingPromptMessage(
      { from: { id: 423098794 }, chat: { id: -5451648606, type: 'group' }, text: 'Hello' },
      {
        config: {
          stateDir: tmpState,
          chatId: '-5451648606',
          allowedUserIds: ['423098794'],
          daemon: { defaultModel: 'flash' },
          routing: { mode: 'auto_topics', projects: {} },
        },
        tgClient,
        createAgClient,
        env: {},
      }
    );

    assert.equal(res.handled, false);
    assert.equal(res.reason, 'api_error');
    assert.ok(sent[0].html.includes('npm run capture-runtime'));
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});
