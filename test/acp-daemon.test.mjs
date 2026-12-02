import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BOT_COMMANDS,
  createAcpTelegramController,
  extractAskQuestions,
  stripDuplicateAskQuestionText,
} from '../src/acp-daemon.mjs';
import { normalizeQuotaPayload } from '../src/limits.mjs';
import { evaluateToolCall } from '../src/policy.mjs';

function createMockTgClient() {
  let nextId = 100;
  const sent = [];
  const edited = [];
  const deleted = [];
  const callbacks = [];
  const actions = [];

  return {
    sent,
    edited,
    deleted,
    callbacks,
    actions,
    async sendMessage(msg) {
      const id = ++nextId;
      sent.push({ message_id: id, ...msg });
      return { message_id: id };
    },
    async editMessageText(msg) {
      edited.push(msg);
      return { message_id: msg.messageId };
    },
    async deleteMessage(msg) {
      deleted.push(msg);
      return true;
    },
    async answerCallbackQuery(msg) {
      callbacks.push(msg);
      return true;
    },
    async sendChatAction(msg) {
      actions.push(msg);
      return true;
    },
    async getFile({ fileId }) {
      return { file_path: `photos/${fileId}.jpg` };
    },
    async downloadFileBuffer() {
      return Buffer.from('fake-jpeg-bytes');
    },
  };
}

function createMockAcpClient() {
  const client = new EventEmitter();
  let sessionCounter = 0;
  let permHandler = null;
  const calls = {
    newSession: [],
    resumeSession: [],
    prompt: [],
    cancel: [],
    setConfigOption: [],
    respondPermission: [],
    listSessions: 0,
  };
  const promptResolvers = [];

  const defaultConfigOptions = [
    {
      id: 'model',
      name: 'Model',
      currentValue: 'gemini-4-neon',
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
    {
      id: 'mode',
      name: 'Mode',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ];

  client.serverInfo = { name: 'Antigravity ACP Server', version: '1.5.20' };
  client.calls = calls;
  client.isAlive = () => true;
  client.getDiagnostics = () => ({
    alive: true,
    pid: 9999,
    initialized: true,
    serverInfo: client.serverInfo,
    recentStderr: [],
  });
  client.ensureReady = async () => ({ agentInfo: client.serverInfo });
  client.onPermissionRequest = (fn) => {
    permHandler = fn;
  };
  client.triggerPermission = async (rpcMsg) => {
    assert.ok(permHandler, 'permission handler must be registered');
    return permHandler(rpcMsg);
  };
  client.respondPermission = (rpcId, payload) => {
    calls.respondPermission.push({ rpcId, payload });
  };
  client.newSession = async (params) => {
    calls.newSession.push(params);
    const sid = `sess-${++sessionCounter}`;
    return { sessionId: sid, configOptions: structuredClone(defaultConfigOptions) };
  };
  client.resumeSession = async (params) => {
    calls.resumeSession.push(params);
    return { sessionId: params.sessionId, configOptions: structuredClone(defaultConfigOptions) };
  };
  client.listSessions = async () => {
    calls.listSessions += 1;
    return {
      sessions: [
        { sessionId: 'sess-old-1', cwd: process.cwd(), title: 'Refactor auth', updatedAt: '2026-12-01T09:00:00Z' },
      ],
    };
  };
  client.setConfigOption = async ({ sessionId, configId, value }) => {
    calls.setConfigOption.push({ sessionId, configId, value });
    const next = structuredClone(defaultConfigOptions);
    const target = next.find((c) => c.id === configId);
    if (target) target.currentValue = value;
    return { configOptions: next };
  };
  client.prompt = (params) => {
    calls.prompt.push(params);
    return new Promise((resolve, reject) => {
      promptResolvers.push({ resolve, reject, params });
    });
  };
  client.resolveNextPrompt = (result = { stopReason: 'end_turn' }) => {
    const entry = promptResolvers.shift();
    assert.ok(entry, 'Expected an in-flight prompt');
    entry.resolve(result);
  };
  client.cancel = async (params) => {
    calls.cancel.push(params);
    const entry = promptResolvers.shift();
    if (entry) entry.reject(new Error('cancelled'));
  };
  client.close = async () => {};

  return client;
}

test('multi-turn continuity, compact live status, permission buttons & session resume across restarts', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-acp-e2e-'));
  try {
    const tg = createMockTgClient();
    const acp = createMockAcpClient();
    const config = {
      version: '2.0.0',
      rootDir: process.cwd(),
      stateDir: tmpState,
      chatId: '-100500',
      allowedUserIds: ['42'],
      acp: {
        defaultMode: 'default',
        verbosity: 'compact',
        projectsRoot: path.dirname(process.cwd()),
        defaultWorkspace: process.cwd(),
        statusThrottleMs: 10,
      },
    };

    const ctrl = createAcpTelegramController({ config, tgClient: tg, acpClient: acp });

    // Unauthorized sender is blocked
    const denied = await ctrl.handleMessage({
      from: { id: 999 },
      chat: { id: -100500, type: 'supergroup' },
      text: 'hack',
    });
    assert.equal(denied.reason, 'unauthorized');

    // Turn 1: user sends prompt -> creates session, streams tool updates & permission card
    const turn1 = await ctrl.handleMessage({
      from: { id: 42 },
      chat: { id: -100500, type: 'supergroup' },
      message_thread_id: 7,
      text: 'Run tests',
    });
    assert.equal(turn1.started, true);
    assert.equal(turn1.sessionId, 'sess-1');
    assert.equal(acp.calls.newSession.length, 1);

    // Tool call emits single compact "Working..." message
    acp.emit('session_update', {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        name: 'read_file',
        kind: 'read',
        args: { Path: '/tmp/a.js' },
        status: 'in_progress',
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    const statusMsg = tg.sent.find((m) => m.html.includes('Working…'));
    assert.ok(statusMsg, 'compact working status message should be sent');

    // Permission request arrives -> Telegram inline card sent
    await acp.triggerPermission({
      id: 'rpc-perm-1',
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-1',
        toolCall: { name: 'run_command', kind: 'execute', args: { CommandLine: 'npm test' } },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });

    const permCard = tg.sent.find((m) => m.html.includes('Permission Required'));
    assert.ok(permCard);
    const allowBtn = permCard.replyMarkup.inline_keyboard[0][0].callback_data;
    assert.ok(allowBtn.startsWith('ap:'));

    // User taps Allow in Telegram -> ACP receives selected optionId
    await ctrl.handleCallbackQuery({
      id: 'cq-1',
      from: { id: 42 },
      message: { message_id: permCard.message_id, chat: { id: -100500, type: 'supergroup' }, message_thread_id: 7 },
      data: allowBtn,
    });
    assert.equal(acp.calls.respondPermission.length, 1);
    assert.deepEqual(acp.calls.respondPermission[0], {
      rpcId: 'rpc-perm-1',
      payload: { optionId: 'allow' },
    });

    // Agent streams final response & ends turn -> working status deleted, full reply sent
    acp.emit('session_update', {
      sessionId: 'sess-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All tests **passed**!' } },
    });
    acp.resolveNextPrompt({ stopReason: 'end_turn' });
    await turn1.turnPromise;

    assert.ok(tg.deleted.some((d) => d.messageId === statusMsg.message_id), 'compact working status deleted on completion');
    assert.ok(tg.sent.some((m) => m.html.includes('All tests <b>passed</b>!')));

    // Turn 2: follow-up message in SAME topic continues sess-1 (NO newSession call!)
    const turn2 = await ctrl.handleMessage({
      from: { id: 42 },
      chat: { id: -100500, type: 'supergroup' },
      message_thread_id: 7,
      text: 'Now check lint',
    });
    assert.equal(turn2.sessionId, 'sess-1');
    assert.equal(acp.calls.newSession.length, 1, 'must reuse active sessionId across turns');
    acp.resolveNextPrompt({ stopReason: 'end_turn' });
    await turn2.turnPromise;

    // Simulate daemon restart: new controller resumes persisted sess-1 via session/resume
    const acp2 = createMockAcpClient();
    const ctrl2 = createAcpTelegramController({ config, tgClient: tg, acpClient: acp2 });
    const turn3 = await ctrl2.handleMessage({
      from: { id: 42 },
      chat: { id: -100500, type: 'supergroup' },
      message_thread_id: 7,
      text: 'Continue after restart',
    });
    assert.equal(turn3.sessionId, 'sess-1');
    assert.equal(acp2.calls.resumeSession.length, 1);
    assert.equal(acp2.calls.resumeSession[0].sessionId, 'sess-1');
    acp2.resolveNextPrompt({ stopReason: 'end_turn' });
    await turn3.turnPromise;
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('interactive ask_question wizard handles single-select, multi-select, deduplication & submits to same session', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-acp-q-'));
  try {
    const tg = createMockTgClient();
    const acp = createMockAcpClient();
    const config = {
      version: '2.0.0',
      rootDir: process.cwd(),
      stateDir: tmpState,
      chatId: '777',
      allowedUserIds: ['777'],
      acp: { defaultMode: 'default', verbosity: 'quiet', defaultWorkspace: process.cwd() },
    };

    const ctrl = createAcpTelegramController({ config, tgClient: tg, acpClient: acp });

    const turn1 = await ctrl.handleMessage({
      from: { id: 777 },
      chat: { id: 777, type: 'private' },
      text: 'Plan refactor',
    });

    const questions = [
      { question: 'Choose architecture?', options: ['(Recommended) ACP', 'Legacy'], is_multi_select: false },
      { question: 'Enable features?', options: ['Photos', 'Systemd'], is_multi_select: true },
    ];
    acp.emit('session_update', {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'ask-1',
        name: 'ask_question',
        rawInput: { questions },
      },
    });
    acp.emit('session_update', {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: 'Here is my analysis.\n\nChoose architecture?\n- [1] (Recommended) ACP\n- [2] Legacy\n',
        },
      },
    });
    acp.resolveNextPrompt({ stopReason: 'end_turn' });
    await turn1.turnPromise;

    // Duplicate question tail was stripped from main agent reply
    const replyMsg = tg.sent.find((m) => m.html.includes('Here is my analysis.'));
    assert.ok(replyMsg);
    assert.ok(!replyMsg.html.includes('- [1] (Recommended) ACP'));

    // Q1 interactive button card was sent
    const q1Card = tg.sent.find((m) => m.html.includes('Choose architecture?'));
    assert.ok(q1Card);
    const q1Opt0 = q1Card.replyMarkup.inline_keyboard[0][0].callback_data;
    assert.ok(q1Opt0.startsWith('aq:'));

    // Tap Q1 option 0 -> advances to Q2 (multi-select)
    await ctrl.handleCallbackQuery({
      id: 'cq-q1',
      from: { id: 777 },
      message: { message_id: q1Card.message_id, chat: { id: 777, type: 'private' } },
      data: q1Opt0,
    });

    const q2Card = tg.sent.find((m) => m.html.includes('Enable features?'));
    assert.ok(q2Card);
    const q2Opt0 = q2Card.replyMarkup.inline_keyboard[0][0].callback_data;
    const q2Opt1 = q2Card.replyMarkup.inline_keyboard[1][0].callback_data;
    const q2Submit = q2Card.replyMarkup.inline_keyboard[2][0].callback_data;

    // Toggle both multi-select options, then tap Submit
    await ctrl.handleCallbackQuery({
      id: 'cq-q2-0',
      from: { id: 777 },
      message: { message_id: q2Card.message_id, chat: { id: 777, type: 'private' } },
      data: q2Opt0,
    });
    await ctrl.handleCallbackQuery({
      id: 'cq-q2-1',
      from: { id: 777 },
      message: { message_id: q2Card.message_id, chat: { id: 777, type: 'private' } },
      data: q2Opt1,
    });
    await ctrl.handleCallbackQuery({
      id: 'cq-q2-sub',
      from: { id: 777 },
      message: { message_id: q2Card.message_id, chat: { id: 777, type: 'private' } },
      data: q2Submit,
    });

    // Combined answer submitted automatically to the SAME session (sess-1)!
    assert.equal(acp.calls.prompt.length, 2);
    assert.equal(acp.calls.prompt[1].sessionId, 'sess-1');
    const submittedText = acp.calls.prompt[1].prompt[0].text;
    assert.ok(submittedText.includes('(Recommended) ACP'));
    assert.ok(submittedText.includes('Photos, Systemd'));

    acp.resolveNextPrompt({ stopReason: 'end_turn' });
    await new Promise((r) => setTimeout(r, 15));
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('slash commands (/status, /limits, /mode, /sessions, /cancel), photo prompts, reply-to-reject guidance & hook guard', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-acp-cmd-'));
  try {
    const tg = createMockTgClient();
    const acp = createMockAcpClient();
    let limitsFetchCount = 0;
    const mockLimitsProvider = {
      async getLimits({ forceRefresh = false } = {}) {
        limitsFetchCount += 1;
        const pct = forceRefresh ? 0.88 : 0.94;
        return normalizeQuotaPayload(
          {
            version: '1.5.20',
            email: 'tester@example.com',
            quota: {
              'gemini-5h': { remaining_fraction: pct, reset_time: '2026-12-02T11:27:26Z', reset_in_seconds: 16000 },
              'gemini-weekly': { remaining_fraction: 0.76, reset_time: '2026-12-08T08:37:31Z', reset_in_seconds: 520000 },
              '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
              '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
            },
          },
          { fetchedAt: '2026-12-02T07:00:00.000Z' }
        );
      },
    };
    const config = {
      version: '2.1.0',
      rootDir: process.cwd(),
      stateDir: tmpState,
      chatId: '777',
      allowedUserIds: ['777'],
      acp: { defaultMode: 'default', verbosity: 'compact', defaultWorkspace: process.cwd() },
    };

    assert.ok(BOT_COMMANDS.some((c) => c.command === 'limits'), 'BOT_COMMANDS must register /limits');
    const ctrl = createAcpTelegramController({
      config,
      tgClient: tg,
      acpClient: acp,
      limitsProvider: mockLimitsProvider,
    });

    // /status includes compact quota summary
    await ctrl.handleMessage({ from: { id: 777 }, chat: { id: 777, type: 'private' }, text: '/status' });
    assert.ok(tg.sent.at(-1).html.includes('TgSync Status'));
    assert.ok(tg.sent.at(-1).html.includes('agy acp 1.5.20'));
    assert.ok(tg.sent.at(-1).html.includes('Gemini 94% 5h / 76% wk'));

    // /limits sends grouped quota card with inline Refresh button
    await ctrl.handleMessage({ from: { id: 777 }, chat: { id: 777, type: 'private' }, text: '/limits' });
    const limitsCard = tg.sent.at(-1);
    assert.ok(limitsCard.html.includes('Gemini Models'));
    assert.ok(limitsCard.html.includes('Claude and GPT models'));
    assert.ok(limitsCard.html.includes('<b>94%</b>'));
    const refreshBtn = limitsCard.replyMarkup.inline_keyboard[0][0].callback_data;
    assert.equal(refreshBtn, 'ac:limits:refresh');

    // Tapping Refresh forces a live reload and edits the card in place
    await ctrl.handleCallbackQuery({
      id: 'cq-limits-refresh',
      from: { id: 777 },
      message: { message_id: limitsCard.message_id, chat: { id: 777, type: 'private' } },
      data: refreshBtn,
    });
    assert.equal(limitsFetchCount, 3);
    assert.ok(tg.edited.at(-1).html.includes('<b>88%</b>'));
    assert.equal(tg.edited.at(-1).messageId, limitsCard.message_id);

    // /mode accept-edits
    await ctrl.handleMessage({ from: { id: 777 }, chat: { id: 777, type: 'private' }, text: '/mode accept-edits' });
    assert.ok(acp.calls.setConfigOption.some((c) => c.configId === 'mode' && c.value === 'accept-edits'));

    // /sessions -> tap inline button to resume sess-old-1
    await ctrl.handleMessage({ from: { id: 777 }, chat: { id: 777, type: 'private' }, text: '/sessions' });
    const sessMenu = tg.sent.at(-1);
    const resumeBtn = sessMenu.replyMarkup.inline_keyboard[0][0].callback_data;
    await ctrl.handleCallbackQuery({
      id: 'cq-sess',
      from: { id: 777 },
      message: { message_id: sessMenu.message_id, chat: { id: 777, type: 'private' } },
      data: resumeBtn,
    });
    assert.equal(acp.calls.resumeSession.at(-1).sessionId, 'sess-old-1');

    // Photo prompt sends base64 image + caption
    const photoTurn = await ctrl.handleMessage({
      from: { id: 777 },
      chat: { id: 777, type: 'private' },
      photo: [{ file_id: 'small' }, { file_id: 'large-img' }],
      caption: 'What is in this screenshot?',
    });
    const lastPrompt = acp.calls.prompt.at(-1).prompt;
    assert.equal(lastPrompt[0].type, 'image');
    assert.equal(lastPrompt[0].data, Buffer.from('fake-jpeg-bytes').toString('base64'));
    assert.equal(lastPrompt[1].text, 'What is in this screenshot?');

    // Reply-to-permission-card with custom guidance rejects & queues follow-up
    await acp.triggerPermission({
      id: 'rpc-perm-2',
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-old-1',
        toolCall: { name: 'run_command', args: { CommandLine: 'npm install foo' } },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
    const permCard = tg.sent.find((m) => m.html.includes('npm install foo'));
    await ctrl.handleMessage({
      from: { id: 777 },
      chat: { id: 777, type: 'private' },
      reply_to_message: { message_id: permCard.message_id },
      text: 'Do not install packages, use built-ins',
    });
    assert.deepEqual(acp.calls.respondPermission.at(-1), {
      rpcId: 'rpc-perm-2',
      payload: { optionId: 'deny' },
    });

    // Resolve turn -> follow-up guidance is sent automatically into same session
    acp.resolveNextPrompt({ stopReason: 'end_turn' });
    await photoTurn.turnPromise;
    assert.ok(acp.calls.prompt.at(-1).prompt[0].text.includes('Do not install packages'));

    // /cancel aborts in-flight turn
    await ctrl.handleMessage({ from: { id: 777 }, chat: { id: 777, type: 'private' }, text: '/cancel' });
    assert.equal(acp.calls.cancel.length, 1);

    // Pure helpers sanity
    assert.equal(extractAskQuestions({ name: 'ask_question', args: { questions: [{ question: 'Hi?', options: ['A'] }] } }).length, 1);
    assert.equal(stripDuplicateAskQuestionText('Intro\nHi?\n- [1] A', [{ question: 'Hi?', options: ['A'] }]), 'Intro');

    // Hook TGSYNC_ACP_MANAGED=1 immediate no-op guard
    const hookRes = spawnSync(process.execPath, [path.join(process.cwd(), 'src', 'hook.mjs'), '--event', 'PreToolUse'], {
      env: { ...process.env, TGSYNC_ACP_MANAGED: '1' },
      input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /' } } }),
      encoding: 'utf8',
    });
    assert.equal(hookRes.status, 0);
    assert.deepEqual(JSON.parse(hookRes.stdout.trim()), { decision: 'allow' });

    // Policy allows antigravity-cli builtin reads
    const cliSkillRead = evaluateToolCall(
      {
        workspacePaths: ['/tmp/ws'],
        toolCall: {
          name: 'read_file',
          args: { Path: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'builtin', 'skills', 'foo', 'SKILL.md') },
        },
      },
      { triggers: { outsideWorkspaceReads: true }, sensitiveFilePatterns: [] }
    );
    assert.equal(cliSkillRead.action, 'pass');
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});
