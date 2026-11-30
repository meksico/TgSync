import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadGrants } from '../src/config.mjs';
import {
  extractChatEventFromUpdate,
  processUpdates,
  requestTelegramConfirmation,
} from '../src/broker.mjs';

function createMockTelegramServer() {
  let nextMessageId = 100;
  let nextUpdateId = 500;
  let activeGetUpdatesCount = 0;
  let conflictTriggered = false;

  const sentMessages = [];
  const editedMessages = [];
  const answeredCallbacks = [];
  const updateQueue = [];

  const client = {
    async sendMessage({ chatId, messageThreadId = null, html, replyMarkup }) {
      const msg = {
        message_id: ++nextMessageId,
        message_thread_id: messageThreadId,
        chat: { id: Number(chatId) },
        text: html,
        replyMarkup,
      };
      sentMessages.push(msg);
      return msg;
    },

    async editMessageText({ chatId, messageId, html }) {
      editedMessages.push({ chatId, messageId, html });
      return { message_id: messageId };
    },

    async answerCallbackQuery({ callbackQueryId, text, showAlert }) {
      answeredCallbacks.push({ callbackQueryId, text, showAlert });
      return true;
    },

    async getUpdates({ offset }) {
      if (activeGetUpdatesCount > 0) {
        conflictTriggered = true;
        const err = new Error('Conflict: terminated by other getUpdates request');
        err.statusCode = 409;
        throw err;
      }
      activeGetUpdatesCount += 1;
      try {
        await new Promise((r) => setTimeout(r, 40));
        if (offset === -1) {
          return updateQueue.slice(-1);
        }
        return updateQueue.filter((u) => offset == null || u.update_id >= offset);
      } finally {
        activeGetUpdatesCount -= 1;
      }
    },
  };

  function pushButtonClick({ callbackData, chatId = 777777, userId = 111, messageId }) {
    updateQueue.push({
      update_id: ++nextUpdateId,
      callback_query: {
        id: `cq_${nextUpdateId}`,
        from: { id: userId },
        message: { message_id: messageId, chat: { id: chatId } },
        data: callbackData,
      },
    });
  }

  function pushReplyMessage({ replyToMessageId, text, chatId = 777777, userId = 111 }) {
    updateQueue.push({
      update_id: ++nextUpdateId,
      message: {
        message_id: ++nextMessageId,
        from: { id: userId },
        chat: { id: chatId },
        reply_to_message: { message_id: replyToMessageId },
        text,
      },
    });
  }

  return {
    client,
    sentMessages,
    editedMessages,
    answeredCallbacks,
    pushButtonClick,
    pushReplyMessage,
    didConflict: () => conflictTriggered,
  };
}

test('handles concurrent confirmations out-of-order without 409 Conflict + supports reply feedback', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-broker-'));
  try {
    const mockTg = createMockTelegramServer();
    const config = {
      stateDir: tmpState,
      chatId: '777777',
      allowedUserIds: ['111'],
      timeoutSeconds: 5,
      onTimeout: 'ide',
    };

    const evalA = {
      action: 'confirm',
      reasons: [{ code: 'unsandboxed_command', label: 'Unsandboxed command' }],
      details: {
        kind: 'command',
        toolName: 'run_command',
        commandLine: 'npm install left-pad',
        workspacePaths: ['/ws/app'],
        conversationId: 'conv-parallel',
      },
      grantSuggestion: {
        type: 'prefix',
        scope: 'session',
        value: 'npm install',
        buttonLabel: '🔓 Allow "npm install" (Session)',
      },
    };

    const evalB = {
      action: 'confirm',
      reasons: [{ code: 'unsandboxed_command', label: 'Unsandboxed command' }],
      details: {
        kind: 'command',
        toolName: 'run_command',
        commandLine: 'git fetch origin',
        workspacePaths: ['/ws/app'],
        conversationId: 'conv-parallel',
      },
      grantSuggestion: {
        type: 'prefix',
        scope: 'session',
        value: 'git fetch',
        buttonLabel: '🔓 Allow "git fetch" (Session)',
      },
    };

    // Start two concurrent confirmation requests simultaneously
    const pA = requestTelegramConfirmation(evalA, config, mockTg.client);
    const pB = requestTelegramConfirmation(evalB, config, mockTg.client);

    // Wait until both messages have been sent
    while (mockTg.sentMessages.length < 2) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const msgA = mockTg.sentMessages.find((m) => m.text.includes('npm install left-pad'));
    const msgB = mockTg.sentMessages.find((m) => m.text.includes('git fetch origin'));
    assert.ok(msgA && msgB);

    // 1) Unauthorized user attempts to approve msgB -> should be rejected
    const sessionBtnB = msgB.replyMarkup.inline_keyboard[1][0].callback_data;
    mockTg.pushButtonClick({
      callbackData: sessionBtnB,
      chatId: 777777,
      userId: 999, // unauthorized!
      messageId: msgB.message_id,
    });

    // 2) Authorized user approves msgB for session (out-of-order: B before A!)
    mockTg.pushButtonClick({
      callbackData: sessionBtnB,
      chatId: 777777,
      userId: 111,
      messageId: msgB.message_id,
    });

    // 3) Authorized user replies to msgA with custom rejection instructions
    mockTg.pushReplyMessage({
      replyToMessageId: msgA.message_id,
      text: 'Use pnpm instead of npm',
      chatId: 777777,
      userId: 111,
    });

    const [resA, resB] = await Promise.all([pA, pB]);

    assert.equal(mockTg.didConflict(), false, 'getUpdates should never overlap concurrently');
    assert.equal(resB.outcome, 'approve');
    assert.equal(resB.via, 'session_grant');
    assert.equal(resA.outcome, 'deny');
    assert.equal(resA.customReason, 'Use pnpm instead of npm');

    // Verify unauthorized click received alert
    assert.ok(mockTg.answeredCallbacks.some((c) => c.showAlert === true));

    // Verify session grant was persisted
    const grants = loadGrants(path.join(tmpState, 'grants.json'));
    assert.deepEqual(grants.sessions['conv-parallel'].prefixes, ['git fetch']);

    // Verify both Telegram cards were edited to show final state
    assert.equal(mockTg.editedMessages.length, 2);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('returns timeout resolution and updates card when user does not respond in time', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-timeout-'));
  try {
    const mockTg = createMockTelegramServer();
    const config = {
      stateDir: tmpState,
      chatId: '777777',
      allowedUserIds: [],
      timeoutSeconds: 0.25,
      onTimeout: 'ide',
    };

    const evaluation = {
      action: 'confirm',
      reasons: [{ code: 'unsandboxed_command', label: 'Unsandboxed' }],
      details: {
        kind: 'command',
        toolName: 'run_command',
        commandLine: 'curl https://example.com',
        workspacePaths: ['/ws/app'],
        conversationId: 'conv-t',
      },
    };

    const res = await requestTelegramConfirmation(evaluation, config, mockTg.client);
    assert.equal(res.outcome, 'timeout');
    assert.equal(res.fallback, 'ide');
    assert.equal(mockTg.editedMessages.length, 1);
    assert.ok(mockTg.editedMessages[0].html.includes('Timed out'));
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('routes confirmation card to custom project chat & messageThreadId and accepts reply/edit on that chat', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-topic-broker-'));
  try {
    const mockTg = createMockTelegramServer();
    const config = {
      stateDir: tmpState,
      chatId: '111111', // global default differs from custom project target
      allowedUserIds: ['111'],
      timeoutSeconds: 5,
      onTimeout: 'ide',
      routing: {
        mode: 'auto_topics',
        projects: {
          SpecialApp: { chatId: '-100555', messageThreadId: 77 },
        },
      },
    };

    const evaluation = {
      action: 'confirm',
      reasons: [{ code: 'unsandboxed_command', label: 'Unsandboxed' }],
      details: {
        kind: 'command',
        toolName: 'run_command',
        commandLine: 'npm publish --dry-run',
        workspacePaths: ['/ws/SpecialApp'],
        conversationId: 'conv-topic',
      },
    };

    const target = {
      chatId: '-100555',
      messageThreadId: 77,
      autoCreated: false,
    };

    const pendingPromise = requestTelegramConfirmation(evaluation, config, mockTg.client, { target });

    while (mockTg.sentMessages.length < 1) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const sent = mockTg.sentMessages[0];
    assert.equal(sent.chat.id, -100555);
    assert.equal(sent.message_thread_id, 77);

    // Reply inside that specific group chat (-100555)
    mockTg.pushReplyMessage({
      replyToMessageId: sent.message_id,
      text: 'ok',
      chatId: -100555,
      userId: 111,
    });

    const res = await pendingPromise;
    assert.equal(res.outcome, 'approve');
    assert.equal(res.via, 'reply');
    assert.equal(mockTg.editedMessages.length, 1);
    assert.equal(String(mockTg.editedMessages[0].chatId), '-100555');
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('extractChatEventFromUpdate handles message & my_chat_member and processUpdates records last_chat_event.json', async () => {
  const msgEvent = extractChatEventFromUpdate({
    update_id: 1,
    message: {
      message_id: 10,
      chat: { id: -100123456, title: 'My Dev Forum', type: 'supergroup', is_forum: true },
      from: { id: 423098794 },
      text: '/start',
    },
  });
  assert.equal(msgEvent.chatId, '-100123456');
  assert.equal(msgEvent.label, 'My Dev Forum');
  assert.equal(msgEvent.chatType, 'supergroup');
  assert.equal(msgEvent.isForum, true);
  assert.equal(msgEvent.userId, '423098794');

  const memberEvent = extractChatEventFromUpdate({
    update_id: 2,
    my_chat_member: {
      chat: { id: -100987654, title: 'Added Bot Forum', type: 'supergroup', is_forum: true },
      from: { id: 555666 },
    },
  });
  assert.equal(memberEvent.chatId, '-100987654');
  assert.equal(memberEvent.label, 'Added Bot Forum');
  assert.equal(memberEvent.userId, '555666');

  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-chatevent-'));
  try {
    const pendingDir = path.join(tmpState, 'pending');
    const responsesDir = path.join(tmpState, 'responses');
    fs.mkdirSync(pendingDir, { recursive: true });
    fs.mkdirSync(responsesDir, { recursive: true });

    await processUpdates(
      [
        {
          update_id: 3,
          message: {
            message_id: 11,
            chat: { id: -100123456, title: 'My Dev Forum', type: 'supergroup', is_forum: true },
            from: { id: 423098794 },
            text: '/start',
          },
        },
      ],
      {
        pendingDir,
        responsesDir,
        grantsFile: path.join(tmpState, 'grants.json'),
        stateDir: tmpState,
        config: { chatId: '423098794', allowedUserIds: [] },
        tgClient: {},
      }
    );

    const saved = JSON.parse(fs.readFileSync(path.join(tmpState, 'last_chat_event.json'), 'utf8'));
    assert.equal(saved.chatId, '-100123456');
    assert.equal(saved.isForum, true);
    assert.equal(saved.userId, '423098794');
    assert.equal(saved.text, undefined);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});
