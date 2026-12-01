#!/usr/bin/env node
import path from 'node:path';
import { loadConfig, loadGrants } from './config.mjs';
import { evaluateToolCall } from './policy.mjs';
import { createTelegramClient, formatSessionStartHtml } from './telegram.mjs';
import { requestTelegramConfirmation } from './broker.mjs';
import { resolveTelegramTarget, sendMessageWithTopicRecovery } from './routing.mjs';
import { recordAntigravityRuntime } from './runtime.mjs';
import {
  getWorkspaceLabel,
  mirrorStopError,
  mirrorToolUpdate,
  syncConversationTranscript,
} from './transcript.mjs';

// Guard stdout strictly: Antigravity's protojson parser requires ONLY valid JSON on stdout.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
console.log = (...args) => console.error('[tgsync]', ...args);

let decisionSent = false;
function emitDecision(payload) {
  if (decisionSent) return;
  decisionSent = true;
  rawStdoutWrite(`${JSON.stringify(payload)}\n`);
}

function parseArgEvent(argv = process.argv.slice(2)) {
  const idx = argv.indexOf('--event');
  if (idx !== -1 && argv[idx + 1]) {
    return argv[idx + 1].trim();
  }
  return '';
}

function defaultOutputForEvent(event) {
  if (event === 'Stop') return { decision: 'stop' };
  if (event === 'PreToolUse') return { decision: 'allow' };
  return {};
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(chunks.join('')));
    process.stdin.on('error', () => resolve(''));
  });
}

async function safeStream(label, fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`[tgsync] Streaming error (${label}):`, err?.message || err);
  }
}

async function handlePreToolUse(inputPayload, config, tgClient, target) {
  if (tgClient && target?.chatId && config.stream?.enabled) {
    await safeStream('PreToolUse', () =>
      syncConversationTranscript(inputPayload, config, tgClient, { event: 'PreToolUse', target })
    );
  }

  const grantsFile = path.join(config.stateDir, 'grants.json');
  const grants = loadGrants(grantsFile);
  const evaluation = evaluateToolCall(inputPayload, config, grants);

  if (evaluation.action === 'pass') {
    emitDecision({ decision: 'allow' });
    return;
  }

  if (evaluation.action === 'auto_approve') {
    emitDecision({ decision: 'auto_approve' });
    return;
  }

  const fallbackDecision = evaluation.deferDecision || 'ask';

  if (!tgClient || !target?.chatId) {
    console.error('[tgsync] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not configured. Run `npm run setup` in TgSync.');
    emitDecision({ decision: fallbackDecision });
    return;
  }

  try {
    const resolution = await requestTelegramConfirmation(evaluation, config, tgClient, {
      target,
      payload: inputPayload,
    });

    if (resolution.outcome === 'approve') {
      emitDecision({ decision: 'auto_approve' });
      return;
    }

    if (resolution.outcome === 'deny') {
      const reason = resolution.customReason
        ? `Permission denied by user in Telegram: ${resolution.customReason}`
        : 'Permission denied by user in Telegram.';
      emitDecision({ decision: 'deny', reason });
      return;
    }

    if (resolution.outcome === 'ide') {
      emitDecision({ decision: fallbackDecision });
      return;
    }

    if (config.onTimeout === 'deny') {
      emitDecision({
        decision: 'deny',
        reason: 'Confirmation timed out waiting for Telegram response.',
      });
    } else {
      emitDecision({ decision: fallbackDecision });
    }
  } catch (err) {
    console.error('[tgsync] Telegram bridge error, falling back to IDE prompt:', err.message);
    emitDecision({ decision: fallbackDecision });
  }
}

async function main() {
  const argEvent = parseArgEvent();
  let fallbackOutput = defaultOutputForEvent(argEvent || 'PreToolUse');

  // Inside TgSync ACP-managed sessions, TgSync is the native ACP host client;
  // immediately no-op legacy hooks so they never double-gate or double-post.
  if (process.env.TGSYNC_ACP_MANAGED === '1') {
    emitDecision(fallbackOutput);
    return;
  }

  const handleFatalSignal = () => {
    emitDecision(fallbackOutput);
    process.exit(0);
  };
  process.once('SIGTERM', handleFatalSignal);
  process.once('SIGINT', handleFatalSignal);

  const rawInput = await readStdin();
  if (!rawInput.trim()) {
    emitDecision(fallbackOutput);
    return;
  }

  let inputPayload;
  try {
    inputPayload = JSON.parse(rawInput);
  } catch (err) {
    console.error('[tgsync] Invalid JSON on stdin, falling back cleanly:', err.message);
    emitDecision(fallbackOutput);
    return;
  }

  const event = argEvent || String(inputPayload.hookEventName || 'PreToolUse').trim();
  fallbackOutput = defaultOutputForEvent(event);

  const config = loadConfig();
  const hasTelegram = Boolean(
    config.botToken &&
    (config.chatId || Object.keys(config.routing?.projects ?? {}).length > 0)
  );
  const tgClient = hasTelegram ? createTelegramClient(config.botToken) : null;

  let target = {
    chatId: config.chatId,
    messageThreadId: config.routing?.defaultThreadId ?? null,
    autoCreated: false,
  };
  if (tgClient) {
    try {
      target = await resolveTelegramTarget(inputPayload, config, tgClient);
    } catch (err) {
      console.error('[tgsync] Target routing fallback:', err?.message || err);
    }
  }

  if (target?.chatId) {
    await safeStream('runtime', () =>
      recordAntigravityRuntime({
        payload: inputPayload,
        target,
        stateDir: config.stateDir,
      })
    );
  }

  switch (event) {
    case 'SessionStart': {
      if (tgClient && target?.chatId && config.stream?.enabled && config.stream?.sessionStart !== false) {
        await safeStream('SessionStart', async () => {
          const html = formatSessionStartHtml({
            workspaceLabel: getWorkspaceLabel(inputPayload),
            conversationId: inputPayload.conversationId,
            modelName: inputPayload.modelName,
          });
          await sendMessageWithTopicRecovery(
            target,
            { html, disableNotification: true },
            inputPayload,
            config,
            tgClient
          );
        });
      }
      emitDecision({});
      return;
    }

    case 'PreInvocation': {
      if (tgClient && target?.chatId && config.stream?.enabled) {
        await safeStream('PreInvocation', () =>
          syncConversationTranscript(inputPayload, config, tgClient, { event: 'PreInvocation', target })
        );
      }
      emitDecision({});
      return;
    }

    case 'PostToolUse': {
      if (tgClient && target?.chatId && config.stream?.enabled) {
        await safeStream('PostToolUse:transcript', () =>
          syncConversationTranscript(inputPayload, config, tgClient, { event: 'PostToolUse', target })
        );
        await safeStream('PostToolUse:tool', () =>
          mirrorToolUpdate(inputPayload, config, tgClient, { target })
        );
      }
      emitDecision({});
      return;
    }

    case 'PostInvocation': {
      if (tgClient && target?.chatId && config.stream?.enabled) {
        await safeStream('PostInvocation', () =>
          syncConversationTranscript(inputPayload, config, tgClient, { event: 'PostInvocation', target })
        );
      }
      emitDecision({});
      return;
    }

    case 'Stop': {
      if (tgClient && target?.chatId && config.stream?.enabled) {
        await safeStream('Stop:transcript', () =>
          syncConversationTranscript(inputPayload, config, tgClient, { event: 'Stop', target })
        );
        if (
          config.stream?.stopErrors !== false &&
          (inputPayload.terminationReason === 'ERROR' || inputPayload.error)
        ) {
          await safeStream('Stop:error', () =>
            mirrorStopError(inputPayload, config, tgClient, { target })
          );
        }
      }
      emitDecision({ decision: 'stop' });
      return;
    }

    case 'PreToolUse':
    default: {
      await handlePreToolUse(inputPayload, config, tgClient, target);
      return;
    }
  }
}

main().catch((err) => {
  console.error('[tgsync] Unexpected error:', err);
  emitDecision(defaultOutputForEvent(parseArgEvent() || 'PreToolUse'));
});
