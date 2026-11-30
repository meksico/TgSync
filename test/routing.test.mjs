import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractProjectIdentity,
  findManualProjectRoute,
  loadTopicsState,
  resolveTelegramTarget,
  sendMessageWithTopicRecovery,
} from '../src/routing.mjs';

test('findManualProjectRoute respects exact path > basename > case-insensitive basename > wildcard precedence', () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-ws-'));
  try {
    const projectDir = path.join(wsDir, 'MyProject');
    fs.mkdirSync(projectDir, { recursive: true });
    const identity = extractProjectIdentity({ workspacePaths: [projectDir] });

    // Wildcard match
    const cfgWildcard = {
      routing: { projects: { '*': { chatId: '-100999', messageThreadId: 10 } } },
    };
    assert.deepEqual(findManualProjectRoute(identity, cfgWildcard), {
      chatId: '-100999',
      messageThreadId: 10,
    });

    // Case-insensitive basename beats wildcard
    const cfgCaseInsensitive = {
      routing: {
        projects: {
          '*': 10,
          myproject: 20,
        },
      },
    };
    assert.deepEqual(findManualProjectRoute(identity, cfgCaseInsensitive), {
      chatId: null,
      messageThreadId: 20,
    });

    // Exact basename beats case-insensitive basename
    const cfgBasename = {
      routing: {
        projects: {
          myproject: 20,
          MyProject: 30,
        },
      },
    };
    assert.deepEqual(findManualProjectRoute(identity, cfgBasename), {
      chatId: null,
      messageThreadId: 30,
    });

    // Exact workspace path beats basename
    const cfgExact = {
      routing: {
        projects: {
          MyProject: 30,
          [identity.workspacePath]: { chatId: '-100555', messageThreadId: 40 },
        },
      },
    };
    assert.deepEqual(findManualProjectRoute(identity, cfgExact), {
      chatId: '-100555',
      messageThreadId: 40,
    });
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('resolveTelegramTarget auto-creates a topic once, caches it, and deduplicates parallel calls', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-routing-'));
  try {
    let createCalls = 0;
    const tgClient = {
      async createForumTopic({ chatId, name, iconColor }) {
        createCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        return { message_thread_id: 100 + createCalls, name, icon_color: iconColor, chat_id: chatId };
      },
    };

    const config = {
      stateDir: tmpState,
      chatId: '-100123456',
      routing: { mode: 'auto_topics', defaultThreadId: null, topicNamePrefix: '', projects: {} },
    };

    const payload = { workspacePaths: ['/Users/dev/AlphaApp'] };

    // 4 parallel calls for the same project -> createForumTopic called exactly once
    const results = await Promise.all([
      resolveTelegramTarget(payload, config, tgClient),
      resolveTelegramTarget(payload, config, tgClient),
      resolveTelegramTarget(payload, config, tgClient),
      resolveTelegramTarget(payload, config, tgClient),
    ]);

    assert.equal(createCalls, 1);
    for (const res of results) {
      assert.equal(res.chatId, '-100123456');
      assert.equal(res.messageThreadId, 101);
      assert.equal(res.source, 'auto_topic');
      assert.equal(res.autoCreated, true);
    }

    // Subsequent call hits topics.json cache directly
    const cached = await resolveTelegramTarget(payload, config, tgClient);
    assert.equal(createCalls, 1);
    assert.equal(cached.messageThreadId, 101);

    const savedState = loadTopicsState(path.join(tmpState, 'topics.json'));
    assert.equal(Object.keys(savedState.topics).length, 1);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('sendMessageWithTopicRecovery recreates deleted auto-topic and retries sendMessage', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-recover-'));
  try {
    let nextThread = 200;
    const sendCalls = [];
    const tgClient = {
      async createForumTopic({ name }) {
        nextThread += 1;
        return { message_thread_id: nextThread, name };
      },
      async sendMessage({ chatId, messageThreadId, html }) {
        sendCalls.push({ chatId, messageThreadId, html });
        if (messageThreadId === 201) {
          const err = new Error('Bad Request: message thread not found');
          err.statusCode = 400;
          throw err;
        }
        return { message_id: 999, message_thread_id: messageThreadId };
      },
    };

    const config = {
      stateDir: tmpState,
      chatId: '-100123456',
      routing: { mode: 'auto_topics', defaultThreadId: null, topicNamePrefix: '', projects: {} },
    };
    const payload = { workspacePaths: ['/Users/dev/BetaApp'] };

    // Initial topic creation -> thread 201
    const target = await resolveTelegramTarget(payload, config, tgClient);
    assert.equal(target.messageThreadId, 201);

    // Send fails on 201 -> automatically recreates 202 and retries!
    const sent = await sendMessageWithTopicRecovery(
      target,
      { html: 'Hello BetaApp' },
      payload,
      config,
      tgClient
    );

    assert.equal(sent.message_id, 999);
    assert.equal(target.messageThreadId, 202);
    assert.equal(sendCalls.length, 2);
    assert.equal(sendCalls[0].messageThreadId, 201);
    assert.equal(sendCalls[1].messageThreadId, 202);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('resolveTelegramTarget gracefully falls back on non-forum chat and caches unsupported state', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-nonforum-'));
  try {
    let createCalls = 0;
    const tgClient = {
      async createForumTopic() {
        createCalls += 1;
        const err = new Error('Bad Request: the chat is not a forum');
        err.statusCode = 400;
        throw err;
      },
    };

    const config = {
      stateDir: tmpState,
      chatId: '423098794',
      routing: { mode: 'auto_topics', defaultThreadId: null, topicNamePrefix: '', projects: {} },
    };
    const payload = { workspacePaths: ['/Users/dev/TgSync'] };

    const first = await resolveTelegramTarget(payload, config, tgClient);
    assert.equal(first.chatId, '423098794');
    assert.equal(first.messageThreadId, null);
    assert.equal(first.source, 'default');
    assert.equal(createCalls, 1);

    // Immediate second call should respect unsupportedChats TTL and avoid hammering API
    const second = await resolveTelegramTarget(payload, config, tgClient);
    assert.equal(second.messageThreadId, null);
    assert.equal(createCalls, 1);

    const state = loadTopicsState(path.join(tmpState, 'topics.json'));
    assert.ok(state.unsupportedChats['423098794']);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});
