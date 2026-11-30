import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureStateDirs } from './config.mjs';
import { sendMessageWithTopicRecovery } from './routing.mjs';
import {
  formatAgentMessageChunks,
  formatAnswerHtml,
  formatQuestionHtml,
  formatStopErrorHtml,
  formatThinkingChunks,
  formatToolUpdateHtml,
  formatUserMessageChunks,
} from './telegram.mjs';

const SUMMARY_TOOL_NAMES = new Set([
  'run_command',
  'Bash',
  'shell',
  'code_execution',
  'execute_command',
  'run_terminal_cmd',
  'write_file',
  'write_to_file',
  'Write',
  'create_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'Edit',
  'replace',
  'apply_patch',
  'delete_file',
  'remove_file',
  'search_web',
  'invoke_subagent',
  'run_workflow',
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function unlinkSafe(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore ENOENT
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function acquireCursorLock(lockFile, maxWaitMs = 2500) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      const existing = readJsonSafe(lockFile);
      const stale =
        !existing ||
        !isProcessAlive(existing.pid) ||
        Date.now() - (existing.acquiredAt ?? 0) > 30_000;
      if (stale) {
        unlinkSafe(lockFile);
        continue;
      }
      await sleep(30);
    }
  }
  return false;
}

function releaseCursorLock(lockFile) {
  const existing = readJsonSafe(lockFile);
  if (existing?.pid === process.pid) {
    unlinkSafe(lockFile);
  }
}

function getSafeConversationKey(payload) {
  const rawId = String(
    payload?.conversationId ?? payload?.conversation_id ?? payload?.session_id ?? ''
  ).trim();
  if (rawId) {
    return rawId.replace(/[^a-zA-Z0-9._-]/g, '_');
  }
  const transcriptPath = String(payload?.transcriptPath ?? payload?.transcript_path ?? '').trim();
  if (transcriptPath) {
    return `path_${sha256(transcriptPath).slice(0, 16)}`;
  }
  return 'default';
}

export function getWorkspaceLabel(payload) {
  const wp = Array.isArray(payload?.workspacePaths)
    ? payload.workspacePaths[0]
    : Array.isArray(payload?.workspace_paths)
      ? payload.workspace_paths[0]
      : payload?.cwd;
  if (!wp || typeof wp !== 'string') return '';
  return path.basename(wp) || wp;
}

export function parseUserInputContent(raw) {
  const str = String(raw ?? '');
  if (!str.trim()) return '';
  const match = str.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match) {
    return match[1].trim();
  }
  return str
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
}

export function parseAskQuestionArgs(rawArgs) {
  let args = rawArgs;
  for (let i = 0; i < 2 && typeof args === 'string'; i++) {
    try {
      args = JSON.parse(args);
    } catch {
      break;
    }
  }
  let questions = args && typeof args === 'object' ? args.questions : null;
  for (let i = 0; i < 2 && typeof questions === 'string'; i++) {
    try {
      questions = JSON.parse(questions);
    } catch {
      break;
    }
  }
  return Array.isArray(questions) ? questions : [];
}

export function stripToolTimestamps(raw) {
  const lines = String(raw ?? '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (/^(?:Created At|Completed At):\s*/.test(trimmed)) {
      i += 1;
    } else {
      break;
    }
  }
  return lines.slice(i).join('\n').trim();
}

function loadFullTranscriptMap(transcriptPath) {
  const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  const map = new Map();
  if (!fs.existsSync(fullPath)) return map;
  let raw;
  try {
    raw = fs.readFileSync(fullPath, 'utf8');
  } catch {
    return map;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      if (typeof entry?.step_index === 'number') {
        map.set(entry.step_index, entry);
      }
    } catch {
      // Ignore partial or malformed lines
    }
  }
  return map;
}

export function readTranscriptNewSteps(transcriptPath, lastStepIndex = -1) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return [];
  }

  const candidates = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      if (typeof entry?.step_index === 'number' && entry.step_index > lastStepIndex) {
        candidates.push(entry);
      }
    } catch {
      // Ignore incomplete trailing line
    }
  }

  candidates.sort((a, b) => a.step_index - b.step_index);

  // Stop at the first RUNNING step so we never emit or advance past an incomplete step
  const completedSteps = [];
  for (const entry of candidates) {
    if (entry.status === 'RUNNING') break;
    completedSteps.push(entry);
  }

  const needsFull = completedSteps.some(
    (entry) => Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('content')
  );
  if (needsFull) {
    const fullMap = loadFullTranscriptMap(transcriptPath);
    for (const entry of completedSteps) {
      if (Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('content')) {
        const fullEntry = fullMap.get(entry.step_index);
        if (fullEntry && typeof fullEntry.content === 'string') {
          entry.content = fullEntry.content;
        }
      }
    }
  }

  return completedSteps;
}

export function shouldMirrorToolUpdate(toolName, error, mode = 'summary') {
  const normalizedMode = String(mode || 'summary').toLowerCase();
  if (normalizedMode === 'off') return false;
  if (error) return true;
  if (normalizedMode === 'errors_only') return false;
  if (normalizedMode === 'all') return Boolean(toolName);
  return SUMMARY_TOOL_NAMES.has(String(toolName || ''));
}

export function selectInitialSteps(newSteps, { mode = 'latest_turn', event = '', lastUserInput = '' } = {}) {
  if (!Array.isArray(newSteps) || newSteps.length === 0 || mode === 'full') {
    return { stepsToProcess: newSteps ?? [], skippedUpToStepIndex: -1 };
  }

  if (mode === 'none') {
    return {
      stepsToProcess: [],
      skippedUpToStepIndex: newSteps[newSteps.length - 1].step_index,
    };
  }

  const isExplicitUserStep = (step) =>
    step?.type === 'USER_INPUT' && (step?.source === 'USER_EXPLICIT' || !step?.source);

  let lastUserIdx = -1;
  for (let i = newSteps.length - 1; i >= 0; i -= 1) {
    if (isExplicitUserStep(newSteps[i])) {
      lastUserIdx = i;
      break;
    }
  }

  if (event === 'PreInvocation' && lastUserInput) {
    const incomingText = parseUserInputContent(lastUserInput);
    const lastStepUserText = lastUserIdx !== -1
      ? parseUserInputContent(newSteps[lastUserIdx].content)
      : '';
    if (lastUserIdx === -1 || (incomingText && incomingText !== lastStepUserText)) {
      return {
        stepsToProcess: [],
        skippedUpToStepIndex: newSteps[newSteps.length - 1].step_index,
      };
    }
  }

  if (lastUserIdx > 0) {
    return {
      stepsToProcess: newSteps.slice(lastUserIdx),
      skippedUpToStepIndex: newSteps[lastUserIdx - 1].step_index,
    };
  }

  if (lastUserIdx === 0) {
    return { stepsToProcess: newSteps, skippedUpToStepIndex: -1 };
  }

  // No USER_INPUT step present and multiple steps exist: keep only the newest step
  if (newSteps.length > 1) {
    return {
      stepsToProcess: newSteps.slice(-1),
      skippedUpToStepIndex: newSteps[newSteps.length - 2].step_index,
    };
  }

  return { stepsToProcess: newSteps, skippedUpToStepIndex: -1 };
}

async function sendHtmlChunks(tgClient, target, chunks, payload, config, disableNotification = false) {
  for (const html of chunks) {
    if (!html) continue;
    await sendMessageWithTopicRecovery(
      target,
      { html, disableNotification },
      payload,
      config,
      tgClient
    );
  }
}

export async function syncConversationTranscript(payload, config, tgClient, { event, target } = {}) {
  const streamCfg = config.stream ?? {};
  if (!streamCfg.enabled) return { processed: 0 };

  const resolvedTarget = target ?? {
    chatId: config.chatId,
    messageThreadId: config.routing?.defaultThreadId ?? null,
    autoCreated: false,
  };

  ensureStateDirs(config.stateDir);
  const cursorsDir = path.join(config.stateDir, 'cursors');
  const convKey = getSafeConversationKey(payload);
  const lockFile = path.join(cursorsDir, `${convKey}.lock`);
  const cursorFile = path.join(cursorsDir, `${convKey}.json`);

  const locked = await acquireCursorLock(lockFile);
  if (!locked) {
    console.error(`[tgsync] Timed out waiting for cursor lock (${convKey})`);
    return { processed: 0, lockedOut: true };
  }

  try {
    const isFirstAttach = !fs.existsSync(cursorFile);
    const cursor = readJsonSafe(cursorFile, {
      lastStepIndex: -1,
      lastUserInputHash: null,
      pendingQuestionStepIndex: null,
      updatedAt: Date.now(),
    });
    if (typeof cursor.lastStepIndex !== 'number') cursor.lastStepIndex = -1;

    const workspaceLabel = getWorkspaceLabel(payload);
    const transcriptPath = String(
      payload?.transcriptPath ?? payload?.transcript_path ?? ''
    ).trim();
    const rawNewSteps = transcriptPath
      ? readTranscriptNewSteps(transcriptPath, cursor.lastStepIndex)
      : [];

    let newSteps = rawNewSteps;
    let cursorDirty = false;

    if (isFirstAttach && rawNewSteps.length > 0) {
      const { stepsToProcess, skippedUpToStepIndex } = selectInitialSteps(rawNewSteps, {
        mode: streamCfg.backfillOnAttach ?? 'latest_turn',
        event,
        lastUserInput: payload?.lastUserInput ?? '',
      });
      newSteps = stepsToProcess;
      if (skippedUpToStepIndex > cursor.lastStepIndex) {
        cursor.lastStepIndex = skippedUpToStepIndex;
        cursorDirty = true;
      }
    }

    const hasUserInputStep = newSteps.some(
      (step) => step.type === 'USER_INPUT' && (step.source === 'USER_EXPLICIT' || !step.source)
    );

    if (event === 'PreInvocation' && !hasUserInputStep && payload?.lastUserInput) {
      const userText = parseUserInputContent(payload.lastUserInput);
      if (userText) {
        const hash = sha256(userText);
        if (hash !== cursor.lastUserInputHash) {
          if (streamCfg.userMessages !== false) {
            const chunks = formatUserMessageChunks({ workspaceLabel, text: userText });
            await sendHtmlChunks(tgClient, resolvedTarget, chunks, payload, config, true);
          }
          cursor.lastUserInputHash = hash;
          cursorDirty = true;
        }
      }
    }

    let processed = 0;
    for (const step of newSteps) {
      if (step.type === 'USER_INPUT' && (step.source === 'USER_EXPLICIT' || !step.source)) {
        const userText = parseUserInputContent(step.content);
        if (userText) {
          const hash = sha256(userText);
          if (hash !== cursor.lastUserInputHash) {
            if (streamCfg.userMessages !== false) {
              const chunks = formatUserMessageChunks({ workspaceLabel, text: userText });
              await sendHtmlChunks(tgClient, resolvedTarget, chunks, payload, config, true);
            }
            cursor.lastUserInputHash = hash;
          }
        }
      } else if (step.type === 'PLANNER_RESPONSE') {
        if (streamCfg.includeThinking && typeof step.thinking === 'string' && step.thinking.trim()) {
          const thinkingChunks = formatThinkingChunks({
            workspaceLabel,
            text: step.thinking.trim(),
          });
          await sendHtmlChunks(tgClient, resolvedTarget, thinkingChunks, payload, config, true);
        }

        if (streamCfg.agentMessages !== false && typeof step.content === 'string' && step.content.trim()) {
          const agentChunks = formatAgentMessageChunks({
            workspaceLabel,
            text: step.content.trim(),
          });
          await sendHtmlChunks(tgClient, resolvedTarget, agentChunks, payload, config, false);
        }

        if (streamCfg.agentQuestions !== false && Array.isArray(step.tool_calls)) {
          for (const tc of step.tool_calls) {
            if (tc?.name === 'ask_question') {
              const questions = parseAskQuestionArgs(tc.args);
              if (questions.length > 0) {
                const qHtml = formatQuestionHtml({ workspaceLabel, questions });
                await sendMessageWithTopicRecovery(
                  resolvedTarget,
                  { html: qHtml, disableNotification: false },
                  payload,
                  config,
                  tgClient
                );
                cursor.pendingQuestionStepIndex = step.step_index;
              }
            }
          }
        }
      } else if (step.type === 'GENERIC') {
        if (
          streamCfg.agentQuestions !== false &&
          cursor.pendingQuestionStepIndex != null &&
          typeof step.content === 'string'
        ) {
          const stripped = stripToolTimestamps(step.content);
          if (/^A\d+:/m.test(stripped)) {
            const ansHtml = formatAnswerHtml({ workspaceLabel, answerText: stripped });
            await sendMessageWithTopicRecovery(
              resolvedTarget,
              { html: ansHtml, disableNotification: true },
              payload,
              config,
              tgClient
            );
            cursor.pendingQuestionStepIndex = null;
          }
        }
      }

      cursor.lastStepIndex = Math.max(cursor.lastStepIndex, step.step_index);
      cursor.updatedAt = Date.now();
      writeJsonAtomic(cursorFile, cursor);
      cursorDirty = false;
      processed += 1;
    }

    if (cursorDirty) {
      cursor.updatedAt = Date.now();
      writeJsonAtomic(cursorFile, cursor);
    }

    return { processed };
  } finally {
    releaseCursorLock(lockFile);
  }
}

export async function mirrorToolUpdate(payload, config, tgClient, { target } = {}) {
  const streamCfg = config.stream ?? {};
  if (!streamCfg.enabled) return { sent: false };

  const toolCall = payload?.toolCall ?? payload?.tool_call ?? {};
  const toolName = String(toolCall.name ?? payload?.tool_name ?? '').trim();
  const error = String(payload?.error ?? '').trim();

  if (!shouldMirrorToolUpdate(toolName, error, streamCfg.toolUpdates)) {
    return { sent: false };
  }

  let args = toolCall.args ?? toolCall.arguments ?? payload?.tool_input ?? {};
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = { raw: args };
    }
  }
  if (!args || typeof args !== 'object') args = {};

  const workspaceLabel = getWorkspaceLabel(payload);
  const html = formatToolUpdateHtml({ workspaceLabel, toolName, args, error });
  const disableNotification = error
    ? false
    : Boolean(streamCfg.disableNotificationForTools ?? true);

  const resolvedTarget = target ?? {
    chatId: config.chatId,
    messageThreadId: config.routing?.defaultThreadId ?? null,
    autoCreated: false,
  };

  await sendMessageWithTopicRecovery(
    resolvedTarget,
    { html, disableNotification },
    payload,
    config,
    tgClient
  );

  return { sent: true };
}

export async function mirrorStopError(payload, config, tgClient, { target } = {}) {
  const streamCfg = config.stream ?? {};
  if (!streamCfg.enabled || streamCfg.stopErrors === false) return { sent: false };

  const terminationReason = String(payload?.terminationReason ?? '').trim();
  const error = String(payload?.error ?? '').trim();
  if (terminationReason !== 'ERROR' && !error) {
    return { sent: false };
  }

  const resolvedTarget = target ?? {
    chatId: config.chatId,
    messageThreadId: config.routing?.defaultThreadId ?? null,
    autoCreated: false,
  };

  const workspaceLabel = getWorkspaceLabel(payload);
  const html = formatStopErrorHtml({ workspaceLabel, terminationReason, error });
  await sendMessageWithTopicRecovery(
    resolvedTarget,
    { html, disableNotification: false },
    payload,
    config,
    tgClient
  );

  return { sent: true };
}
