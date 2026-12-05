import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient } from './acp-client.mjs';
import {
  getKnownChatIds,
  readOffset,
  refreshPollerLock,
  releasePollerLock,
  saveOffset,
  tryAcquirePollerLock,
} from './broker.mjs';
import { APP_VERSION, ensureStateDirs } from './config.mjs';
import {
  buildLimitsKeyboard,
  createLimitsProvider,
  formatLimitsCompactSummary,
  formatLimitsTelegramHtml,
} from './limits.mjs';
import { evaluateSessionEditEligibility } from './policy.mjs';
import { loadTopicsState } from './routing.mjs';
import { makeTopicKey, removeDaemonPid, writeDaemonPid } from './runtime.mjs';
import {
  discoverWorkspaces,
  getTopicBinding,
  resolveWorkspaceInput,
  upsertTopicBinding,
} from './session-store.mjs';
import {
  buildAcpPermissionKeyboard,
  buildAcpQuestionKeyboard,
  createTelegramClient,
  escapeHtml,
  formatAcpPermissionHtml,
  formatAcpQuestionHtml,
  formatAcpWorkingHtml,
  formatAgentMessageChunks,
  formatToolUpdateHtml,
} from './telegram.mjs';

const BOT_COMMANDS = [
  { command: 'status', description: 'Show ACP engine, workspace, model, mode & quotas' },
  { command: 'limits', description: 'Show live Antigravity model quotas & reset timers' },
  { command: 'project', description: 'Switch project workspace directory' },
  { command: 'sessions', description: 'List & resume recent Antigravity sessions' },
  { command: 'new', description: 'Start a fresh session in the current workspace' },
  { command: 'cancel', description: 'Cancel the currently running turn' },
  { command: 'model', description: 'Switch AI model for this chat/topic' },
  { command: 'mode', description: 'Switch permission mode (default / accept-edits / plan)' },
  { command: 'effort', description: 'Switch thinking effort level' },
  { command: 'verbose', description: 'Set tool activity display (compact / quiet / verbose)' },
  { command: 'help', description: 'Show Telegram-only workflow commands' },
];

const BUILTIN_COMMANDS = new Set(BOT_COMMANDS.map((c) => c.command));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shortId(id) {
  const s = String(id ?? '').trim();
  return s ? s.slice(0, 8) : 'none';
}

function formatTokenCount(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(Math.round(num));
}

export function isAuthorizedTelegramSender({ chat, from }, config) {
  if (!chat || !from || from.is_bot) return false;
  const chatId = chat.id != null ? String(chat.id) : '';
  const fromId = from.id != null ? String(from.id) : '';
  const chatType = String(chat.type ?? '');

  if (!chatId || !fromId) return false;

  if (chatType === 'group' || chatType === 'supergroup') {
    const knownChats = getKnownChatIds(config);
    if (knownChats.size > 0 && !knownChats.has(chatId)) return false;
    return (
      Array.isArray(config.allowedUserIds) &&
      config.allowedUserIds.length > 0 &&
      config.allowedUserIds.includes(fromId)
    );
  }

  if (chatType === 'private') {
    if (config.chatId && String(config.chatId) !== chatId) return false;
    if (Array.isArray(config.allowedUserIds) && config.allowedUserIds.length > 0) {
      return config.allowedUserIds.includes(fromId);
    }
    return true;
  }

  return false;
}

export function parseSlashCommand(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('/')) return null;
  const match = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  return {
    command: match[1].toLowerCase(),
    args: (match[2] ?? '').trim(),
    raw: trimmed,
  };
}

export function classifyToolKind(update = {}) {
  const kind = String(update.kind ?? '').toLowerCase();
  const name = String(update.name ?? '').toLowerCase();
  if (kind === 'read' || kind === 'search' || /^(read_file|view_file|list_dir|grep_search|find_by_name)$/.test(name)) {
    return 'read';
  }
  if (kind === 'edit' || kind === 'delete' || kind === 'move' || /^(write_file|edit_file|delete_file|replace)/.test(name)) {
    return 'edit';
  }
  if (kind === 'execute' || /^(run_command|bash|shell|execute_command)$/.test(name)) {
    return 'execute';
  }
  return 'other';
}

export function extractAskQuestions(update = {}) {
  if (String(update?.name ?? '') !== 'ask_question') return [];
  const candidates = [update?.rawInput?.questions, update?.args?.questions];
  for (let qs of candidates) {
    for (let i = 0; i < 2 && typeof qs === 'string'; i += 1) {
      try {
        qs = JSON.parse(qs);
      } catch {
        break;
      }
    }
    if (Array.isArray(qs) && qs.length > 0) {
      return qs.filter((q) => q && typeof q.question === 'string' && q.question.trim());
    }
  }
  return [];
}

/**
 * Strips the auto-generated plain-text question block that `agy acp` appends
 * right after an `ask_question` tool call so Telegram doesn't duplicate the
 * interactive option card.
 */
export function stripDuplicateAskQuestionText(assistantText, questions = []) {
  let cleaned = String(assistantText ?? '');
  if (!cleaned.trim() || !Array.isArray(questions) || questions.length === 0) {
    return cleaned.trim();
  }
  for (const q of questions) {
    const qText = String(q?.question ?? '').trim();
    if (!qText) continue;
    const opts = Array.isArray(q?.options) ? q.options : [];
    const blockLines = [qText, ...opts.map((opt, idx) => `- [${idx + 1}] ${String(opt)}`)];
    const block = blockLines.join('\n');
    const idx = cleaned.lastIndexOf(block);
    if (idx !== -1) {
      cleaned = `${cleaned.slice(0, idx)}${cleaned.slice(idx + block.length)}`;
    }
  }
  return cleaned.trim();
}

function summarizeToolLabel(update = {}) {
  const name = String(update.name || update.kind || 'tool');
  const title = String(update.title || '').trim();
  const args = update.args ?? update.rawInput ?? {};
  const cmd = String(args.CommandLine ?? args.command ?? '').trim();
  const file = String(args.Path ?? args.TargetFile ?? args.file_path ?? '').trim();
  if (cmd) return `${name}: ${cmd}`;
  if (file) return `${name}: ${path.basename(file)}`;
  if (title && title !== name) return `${name}: ${title}`;
  return name;
}

function extractConfigValue(configOptions, id) {
  const item = (Array.isArray(configOptions) ? configOptions : []).find((c) => c.id === id);
  return item?.currentValue ?? '';
}

function findConfigOption(configOptions, id) {
  return (Array.isArray(configOptions) ? configOptions : []).find((c) => c.id === id) ?? null;
}

/**
 * Core stateful Telegram <-> ACP controller. Decoupled from the polling loop so
 * every flow (turns, permissions, ask_question pickers, commands, photos) is
 * directly unit- and integration-testable.
 */
export function createAcpTelegramController({
  config,
  tgClient,
  acpClient,
  limitsProvider = null,
}) {
  const stateDir = config.stateDir;
  ensureStateDirs(stateDir);
  const limits =
    limitsProvider ??
    createLimitsProvider({
      agyBin: config.acp?.agyBin || 'agy',
      cwd: config.acp?.defaultWorkspace || config.rootDir || process.cwd(),
    });

  // Runtime maps
  const liveSessions = new Set(); // sessionIds currently loaded in live acpClient
  const resumingSessions = new Set(); // sessionIds currently replaying during resume
  const sessionToTopic = new Map(); // sessionId -> topicKey
  const topicConfigOptions = new Map(); // topicKey -> latest ACP configOptions[]
  const activeTurns = new Map(); // topicKey -> turn state
  const pendingPermissions = new Map(); // reqId -> permission record
  const sessionEditGrants = new Set(); // sessionIds with one-time workspace edit approval
  const pendingQuestions = new Map(); // questionId -> question wizard record
  const topicActiveQuestion = new Map(); // topicKey -> questionId
  const menuCache = new Map(); // menuId -> { createdAt, chatId, messageThreadId, items }

  function findAllowOption(options = []) {
    const list = Array.isArray(options) ? options : [];
    return (
      list.find((o) => String(o.kind || '').toLowerCase() === 'allow_once') ||
      list.find((o) => String(o.kind || '').toLowerCase().includes('allow')) ||
      list.find((o) => /^(allow|approve|proceed)$/i.test(String(o.optionId || o.name || '').trim())) ||
      null
    );
  }

  function isSessionEditGrantActive(sessionId, binding = null) {
    if (!sessionId) return false;
    return sessionEditGrants.has(sessionId) || binding?.editGrantSessionId === sessionId;
  }

  function grantSessionEdits(sessionId, chatId, messageThreadId) {
    if (!sessionId) return;
    sessionEditGrants.add(sessionId);
    upsertTopicBinding(chatId, messageThreadId, { editGrantSessionId: sessionId }, stateDir);
  }

  function revokeSessionEdits(sessionId, chatId, messageThreadId) {
    if (sessionId) {
      sessionEditGrants.delete(sessionId);
    }
    upsertTopicBinding(chatId, messageThreadId, { editGrantSessionId: '' }, stateDir);
  }

  function pruneOldMenus() {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [id, entry] of menuCache) {
      if (entry.createdAt < cutoff) menuCache.delete(id);
    }
  }

  function resolveInitialCwd(chatId, messageThreadId) {
    const existing = getTopicBinding(chatId, messageThreadId, stateDir);
    if (existing?.cwd && fs.existsSync(existing.cwd)) {
      return existing.cwd;
    }

    if (messageThreadId != null) {
      const topics = loadTopicsState(path.join(stateDir, 'topics.json'));
      for (const topic of Object.values(topics.topics)) {
        if (
          String(topic.chatId) === String(chatId) &&
          Number(topic.messageThreadId) === Number(messageThreadId) &&
          topic.projectKey &&
          fs.existsSync(topic.projectKey)
        ) {
          return topic.projectKey;
        }
      }
    }

    const fallback = config.acp?.defaultWorkspace || config.rootDir || process.cwd();
    return fs.existsSync(fallback) ? fallback : process.cwd();
  }

  function getVerbosity(topicKey, binding) {
    return binding?.verbosity || config.acp?.verbosity || 'compact';
  }

  function updateConfigMetadata(topicKey, chatId, messageThreadId, configOptions) {
    if (!Array.isArray(configOptions) || configOptions.length === 0) return;
    topicConfigOptions.set(topicKey, configOptions);
    const model = extractConfigValue(configOptions, 'model');
    const thoughtLevel = extractConfigValue(configOptions, 'thought_level');
    const mode = extractConfigValue(configOptions, 'mode');
    upsertTopicBinding(
      chatId,
      messageThreadId,
      {
        ...(model ? { model } : {}),
        ...(thoughtLevel ? { thoughtLevel } : {}),
        ...(mode ? { mode } : {}),
      },
      stateDir
    );
  }

  async function applySessionPreferences(sessionId, topicKey, chatId, messageThreadId, binding, initialConfigOptions) {
    let currentOptions = Array.isArray(initialConfigOptions) ? initialConfigOptions : [];
    const desiredMode = binding?.mode || config.acp?.defaultMode || 'default';
    const desiredModel = binding?.model || config.acp?.defaultModel || '';
    const desiredThought = binding?.thoughtLevel || config.acp?.defaultThoughtLevel || '';

    const applyIfDifferent = async (configId, desiredValue) => {
      if (!desiredValue) return;
      const opt = findConfigOption(currentOptions, configId);
      if (!opt) return;
      const valid = (opt.options ?? []).some((o) => o.value === desiredValue);
      if (!valid || opt.currentValue === desiredValue) return;
      try {
        const res = await acpClient.setConfigOption({ sessionId, configId, value: desiredValue });
        if (Array.isArray(res?.configOptions)) {
          currentOptions = res.configOptions;
        }
      } catch (err) {
        console.error(`[tgsync] Failed setting ${configId}=${desiredValue}:`, err?.message || err);
      }
    };

    await applyIfDifferent('model', desiredModel);
    await applyIfDifferent('thought_level', desiredThought);
    await applyIfDifferent('mode', desiredMode);
    updateConfigMetadata(topicKey, chatId, messageThreadId, currentOptions);
  }

  async function ensureSession(chatId, messageThreadId, { forceNew = false, overrideCwd = '' } = {}) {
    await acpClient.ensureReady();
    const topicKey = makeTopicKey(chatId, messageThreadId);
    const existing = getTopicBinding(chatId, messageThreadId, stateDir);
    const cwd = overrideCwd || resolveInitialCwd(chatId, messageThreadId);
    const projectName = path.basename(cwd) || cwd;

    if (!forceNew && existing?.sessionId && existing.cwd === cwd) {
      if (existing.editGrantSessionId && existing.editGrantSessionId === existing.sessionId) {
        sessionEditGrants.add(existing.sessionId);
      }
      if (liveSessions.has(existing.sessionId)) {
        sessionToTopic.set(existing.sessionId, topicKey);
        return { sessionId: existing.sessionId, cwd, projectName, binding: existing, created: false };
      }
      // Resume persisted session across daemon restarts
      resumingSessions.add(existing.sessionId);
      try {
        const res = await acpClient.resumeSession({ sessionId: existing.sessionId, cwd });
        liveSessions.add(existing.sessionId);
        sessionToTopic.set(existing.sessionId, topicKey);
        if (Array.isArray(res?.configOptions)) {
          await applySessionPreferences(
            existing.sessionId,
            topicKey,
            chatId,
            messageThreadId,
            existing,
            res.configOptions
          );
        }
        return {
          sessionId: existing.sessionId,
          cwd,
          projectName,
          binding: getTopicBinding(chatId, messageThreadId, stateDir) ?? existing,
          created: false,
        };
      } catch (err) {
        console.error(
          `[tgsync] Could not resume session ${shortId(existing.sessionId)}, starting fresh:`,
          err?.message || err
        );
      } finally {
        resumingSessions.delete(existing.sessionId);
      }
    }

    // Create a fresh ACP session (always starts with workspace edit grant locked)
    if (existing?.sessionId) {
      sessionEditGrants.delete(existing.sessionId);
    }
    const created = await acpClient.newSession({ cwd });
    const sessionId = String(created?.sessionId ?? '');
    if (!sessionId) {
      throw new Error('ACP session/new did not return a sessionId');
    }
    liveSessions.add(sessionId);
    sessionToTopic.set(sessionId, topicKey);

    const saved = upsertTopicBinding(
      chatId,
      messageThreadId,
      {
        sessionId,
        cwd,
        projectName,
        editGrantSessionId: '',
        title: '',
        usage: null,
      },
      stateDir
    );

    if (Array.isArray(created?.configOptions)) {
      await applySessionPreferences(
        sessionId,
        topicKey,
        chatId,
        messageThreadId,
        saved,
        created.configOptions
      );
    }

    return {
      sessionId,
      cwd,
      projectName,
      binding: getTopicBinding(chatId, messageThreadId, stateDir) ?? saved,
      created: true,
    };
  }

  async function flushCompactStatus(turn, { force = false } = {}) {
    if (!turn || turn.finished || turn.verbosity !== 'compact') return;
    const now = Date.now();
    const throttleMs = config.acp?.statusThrottleMs ?? 1800;
    if (!force && turn.statusMessageId && now - turn.lastStatusEditAt < throttleMs) {
      if (!turn.statusTimer) {
        const delay = Math.max(200, throttleMs - (now - turn.lastStatusEditAt));
        turn.statusTimer = setTimeout(() => {
          turn.statusTimer = null;
          flushCompactStatus(turn, { force: true }).catch(() => {});
        }, delay);
      }
      return;
    }

    if (turn.statusTimer) {
      clearTimeout(turn.statusTimer);
      turn.statusTimer = null;
    }

    const html = formatAcpWorkingHtml({
      workspaceLabel: turn.projectName,
      currentTool: turn.currentToolLabel,
      counts: turn.toolCounts,
      failedCount: turn.failedTools.length,
      elapsedSec: Math.floor((now - turn.startedAt) / 1000),
    });

    if (html === turn.lastStatusHtml) return;
    turn.lastStatusHtml = html;
    turn.lastStatusEditAt = now;

    if (!turn.statusMessageId) {
      if (turn.sendingStatus) return;
      turn.sendingStatus = true;
      try {
        const sent = await tgClient.sendMessage({
          chatId: turn.chatId,
          messageThreadId: turn.messageThreadId,
          html,
          disableNotification: true,
        });
        turn.statusMessageId = sent?.message_id ?? null;
      } catch {
        // Non-fatal
      } finally {
        turn.sendingStatus = false;
      }
    } else {
      await tgClient.editMessageText({
        chatId: turn.chatId,
        messageId: turn.statusMessageId,
        html,
      }).catch(() => {});
    }
  }

  async function cleanupWorkingStatus(turn) {
    if (turn.typingTimer) {
      clearInterval(turn.typingTimer);
      turn.typingTimer = null;
    }
    if (turn.statusTimer) {
      clearTimeout(turn.statusTimer);
      turn.statusTimer = null;
    }
    if (turn.statusMessageId) {
      const msgId = turn.statusMessageId;
      turn.statusMessageId = null;
      await tgClient.deleteMessage({
        chatId: turn.chatId,
        messageId: msgId,
      }).catch(async () => {
        // Fallback if bot lacks delete permission in group: edit to compact done line
        await tgClient.editMessageText({
          chatId: turn.chatId,
          messageId: msgId,
          html: `✅ <b>Done</b> <code>[${escapeHtml(turn.projectName)}]</code>`,
        }).catch(() => {});
      });
    }
  }

  async function presentQuestionCard(wizard) {
    const q = wizard.questions[wizard.currentIndex];
    if (!q) return;
    const html = formatAcpQuestionHtml({
      workspaceLabel: wizard.projectName,
      question: q,
      questionIndex: wizard.currentIndex,
      totalQuestions: wizard.questions.length,
      selectedIndices: wizard.selectedIndices,
    });
    const replyMarkup = buildAcpQuestionKeyboard(wizard.questionId, q, wizard.selectedIndices);
    const sent = await tgClient.sendMessage({
      chatId: wizard.chatId,
      messageThreadId: wizard.messageThreadId,
      html,
      replyMarkup,
      disableNotification: false,
    });
    wizard.messageId = sent?.message_id ?? null;
  }

  async function startQuestionWizard({ topicKey, chatId, messageThreadId, sessionId, projectName, questions }) {
    // Clear any stale question for this topic
    const prevQid = topicActiveQuestion.get(topicKey);
    if (prevQid) {
      pendingQuestions.delete(prevQid);
      topicActiveQuestion.delete(topicKey);
    }

    const questionId = crypto.randomBytes(5).toString('hex');
    const wizard = {
      questionId,
      topicKey,
      chatId,
      messageThreadId,
      sessionId,
      projectName,
      questions,
      currentIndex: 0,
      selectedIndices: [],
      answers: [],
      messageId: null,
      createdAt: Date.now(),
    };
    pendingQuestions.set(questionId, wizard);
    topicActiveQuestion.set(topicKey, questionId);
    await presentQuestionCard(wizard);
    return wizard;
  }

  async function advanceQuestionWizard(wizard, answerText) {
    const currentQ = wizard.questions[wizard.currentIndex];
    wizard.answers.push({
      question: currentQ?.question ?? `Question ${wizard.currentIndex + 1}`,
      answer: answerText,
    });

    if (wizard.messageId && currentQ) {
      const resolvedHtml = formatAcpQuestionHtml({
        workspaceLabel: wizard.projectName,
        question: currentQ,
        questionIndex: wizard.currentIndex,
        totalQuestions: wizard.questions.length,
        selectedIndices: wizard.selectedIndices,
        resolvedAnswer: answerText,
      });
      await tgClient.editMessageText({
        chatId: wizard.chatId,
        messageId: wizard.messageId,
        html: resolvedHtml,
        replyMarkup: { inline_keyboard: [] },
      }).catch(() => {});
    }

    wizard.currentIndex += 1;
    wizard.selectedIndices = [];
    wizard.messageId = null;

    if (wizard.currentIndex < wizard.questions.length) {
      await presentQuestionCard(wizard);
      return;
    }

    // All questions answered -> clean up wizard and submit combined answer to the SAME session
    pendingQuestions.delete(wizard.questionId);
    if (topicActiveQuestion.get(wizard.topicKey) === wizard.questionId) {
      topicActiveQuestion.delete(wizard.topicKey);
    }

    const formattedAnswer =
      wizard.answers.length === 1
        ? wizard.answers[0].answer
        : wizard.answers
            .map((a, idx) => `Q${idx + 1}: ${a.question}\nA${idx + 1}: ${a.answer}`)
            .join('\n\n');

    await launchPromptTurn({
      chatId: wizard.chatId,
      messageThreadId: wizard.messageThreadId,
      promptBlocks: [{ type: 'text', text: formattedAnswer }],
    });
  }

  // Handle incoming ACP session/update notifications
  function handleSessionUpdate(params) {
    const sessionId = String(params?.sessionId ?? '');
    if (!sessionId || resumingSessions.has(sessionId)) return;
    const topicKey = sessionToTopic.get(sessionId);
    if (!topicKey) return;

    const update = params?.update ?? {};
    const kind = update.sessionUpdate;
    const turn = activeTurns.get(topicKey);

    if (kind === 'session_info_update' && update.title) {
      const [chatId, threadPart] = topicKey.split('::');
      const threadId = threadPart === 'root' ? null : Number(threadPart);
      upsertTopicBinding(chatId, threadId, { title: String(update.title) }, stateDir);
      return;
    }

    if (kind === 'usage_update') {
      const [chatId, threadPart] = topicKey.split('::');
      const threadId = threadPart === 'root' ? null : Number(threadPart);
      upsertTopicBinding(
        chatId,
        threadId,
        { usage: { used: update.used ?? 0, size: update.size ?? 0 } },
        stateDir
      );
      return;
    }

    if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      const [chatId, threadPart] = topicKey.split('::');
      const threadId = threadPart === 'root' ? null : Number(threadPart);
      updateConfigMetadata(topicKey, chatId, threadId, update.configOptions);
      return;
    }

    if (!turn || turn.sessionId !== sessionId) return;

    if (kind === 'agent_message_chunk') {
      const text = update.content?.text;
      if (typeof text === 'string' && text.length > 0) {
        turn.assistantChunks.push(text);
      }
      return;
    }

    if (kind === 'plan' && Array.isArray(update.entries) && update.entries.length > 0) {
      turn.planEntries = update.entries;
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = String(update.toolCallId ?? '');
      const toolName = String(update.name ?? '');

      if (toolName === 'ask_question') {
        const qs = extractAskQuestions(update);
        if (qs.length > 0 && !turn.seenAskIds.has(toolCallId)) {
          if (toolCallId) turn.seenAskIds.add(toolCallId);
          turn.askedQuestions.push(...qs);
        }
        return;
      }

      const category = classifyToolKind(update);
      const existingTool = toolCallId ? turn.tools.get(toolCallId) : null;
      if (!existingTool && toolCallId) {
        turn.tools.set(toolCallId, {
          name: toolName,
          category,
          status: update.status || 'in_progress',
          reportedVerbose: false,
        });
        turn.toolCounts[category] = (turn.toolCounts[category] || 0) + 1;
      } else if (existingTool && update.status) {
        existingTool.status = update.status;
      }

      turn.currentToolLabel = summarizeToolLabel(update);

      const isFailed =
        update.status === 'failed' ||
        (update.status === 'completed' &&
          typeof update.rawOutput?.exit_code === 'number' &&
          update.rawOutput.exit_code !== 0);

      if (isFailed && toolCallId && !turn.failedToolIds.has(toolCallId)) {
        turn.failedToolIds.add(toolCallId);
        turn.failedTools.push(turn.currentToolLabel);
      }

      if (turn.verbosity === 'compact') {
        flushCompactStatus(turn).catch(() => {});
      } else if (turn.verbosity === 'verbose' && (update.status === 'completed' || update.status === 'failed')) {
        const rec = toolCallId ? turn.tools.get(toolCallId) : null;
        if (!rec || !rec.reportedVerbose) {
          if (rec) rec.reportedVerbose = true;
          const errorStr = isFailed
            ? String(update.rawOutput?.output || `exit code ${update.rawOutput?.exit_code ?? 'error'}`).slice(0, 180)
            : '';
          const html = formatToolUpdateHtml({
            workspaceLabel: turn.projectName,
            toolName: toolName || 'tool',
            args: update.args ?? update.rawInput ?? {},
            error: errorStr,
          });
          tgClient.sendMessage({
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            html,
            disableNotification: !isFailed,
          }).catch(() => {});
        }
      }
    }
  }

  // Handle incoming ACP session/request_permission server->client requests
  async function handlePermissionRequest(rpcMsg) {
    const params = rpcMsg?.params ?? {};
    const sessionId = String(params.sessionId ?? '');
    const topicKey = sessionToTopic.get(sessionId);
    const options = Array.isArray(params.options) ? params.options : [];
    const toolCall = params.toolCall ?? {};

    if (!topicKey) {
      acpClient.respondPermission(rpcMsg.id, { cancelled: true });
      return;
    }

    const [chatId, threadPart] = topicKey.split('::');
    const messageThreadId = threadPart === 'root' ? null : Number(threadPart);
    const binding = getTopicBinding(chatId, messageThreadId, stateDir);
    const workspaceCwd = binding?.cwd || resolveInitialCwd(chatId, messageThreadId);
    const workspaceLabel = binding?.projectName || path.basename(workspaceCwd || '') || 'Workspace';

    const editEligibility = evaluateSessionEditEligibility(toolCall, { workspaceCwd, config });
    const allowOption = findAllowOption(options);

    if (editEligibility.eligible && allowOption && isSessionEditGrantActive(sessionId, binding)) {
      sessionEditGrants.add(sessionId);
      acpClient.respondPermission(rpcMsg.id, { optionId: allowOption.optionId });
      const turn = activeTurns.get(topicKey);
      if (turn) {
        turn.autoApprovedEdits = (turn.autoApprovedEdits || 0) + 1;
      }
      return;
    }

    const allowSessionEdits = Boolean(editEligibility.eligible && allowOption);
    const reqId = crypto.randomBytes(5).toString('hex');
    const record = {
      reqId,
      rpcId: rpcMsg.id,
      sessionId,
      topicKey,
      chatId,
      messageThreadId,
      workspaceLabel,
      toolCall,
      options,
      allowSessionEdits,
      editEligibility,
      messageId: null,
      createdAt: Date.now(),
    };
    pendingPermissions.set(reqId, record);

    const html = formatAcpPermissionHtml({ workspaceLabel, toolCall, resolution: null });
    const replyMarkup = buildAcpPermissionKeyboard(reqId, options, { allowSessionEdits });

    try {
      const sent = await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html,
        replyMarkup,
        disableNotification: false,
      });
      record.messageId = sent?.message_id ?? null;
    } catch (err) {
      pendingPermissions.delete(reqId);
      console.error('[tgsync] Failed sending permission card to Telegram:', err?.message || err);
      acpClient.respondPermission(rpcMsg.id, { cancelled: true });
    }
  }

  acpClient.on('session_update', handleSessionUpdate);
  acpClient.onPermissionRequest(handlePermissionRequest);
  acpClient.on('exit', ({ intentional }) => {
    liveSessions.clear();
    if (!intentional) {
      // Clear orphaned pending permissions cleanly
      for (const [reqId, rec] of pendingPermissions) {
        pendingPermissions.delete(reqId);
        if (rec.messageId) {
          const html = formatAcpPermissionHtml({
            workspaceLabel: rec.workspaceLabel,
            toolCall: rec.toolCall,
            resolution: { cancelled: true },
          });
          tgClient.editMessageText({
            chatId: rec.chatId,
            messageId: rec.messageId,
            html,
            replyMarkup: { inline_keyboard: [] },
          }).catch(() => {});
        }
      }
    }
  });

  async function launchPromptTurn({ chatId, messageThreadId, promptBlocks }) {
    const topicKey = makeTopicKey(chatId, messageThreadId);
    if (activeTurns.has(topicKey)) {
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: '⏳ <b>A turn is already running in this chat.</b> Wait for it to finish, answer any pending permission card, or tap /cancel.',
        disableNotification: true,
      }).catch(() => {});
      return { started: false, reason: 'busy' };
    }

    // Clear any lingering interactive question card when user sends a fresh message
    const staleQid = topicActiveQuestion.get(topicKey);
    if (staleQid) {
      pendingQuestions.delete(staleQid);
      topicActiveQuestion.delete(topicKey);
    }

    let sessionInfo;
    try {
      sessionInfo = await ensureSession(chatId, messageThreadId);
    } catch (err) {
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: `❌ <b>Failed to start Antigravity ACP session:</b>\n<pre>${escapeHtml(String(err?.message || err))}</pre>`,
      }).catch(() => {});
      return { started: false, reason: 'session_error', error: err?.message };
    }

    const verbosity = getVerbosity(topicKey, sessionInfo.binding);
    const turn = {
      topicKey,
      chatId: String(chatId),
      messageThreadId,
      sessionId: sessionInfo.sessionId,
      projectName: sessionInfo.projectName,
      verbosity,
      startedAt: Date.now(),
      finished: false,
      cancelled: false,
      assistantChunks: [],
      tools: new Map(),
      toolCounts: { read: 0, edit: 0, execute: 0, other: 0 },
      failedToolIds: new Set(),
      failedTools: [],
      currentToolLabel: '',
      statusMessageId: null,
      sendingStatus: false,
      lastStatusEditAt: 0,
      lastStatusHtml: '',
      statusTimer: null,
      typingTimer: null,
      seenAskIds: new Set(),
      askedQuestions: [],
      planEntries: [],
      pendingGuidance: null,
    };

    activeTurns.set(topicKey, turn);

    // Send immediate typing indicator and keep it alive while working (paused while waiting on permission)
    const sendTypingIfWorking = () => {
      const hasPendingPerm = Array.from(pendingPermissions.values()).some(
        (p) => p.topicKey === topicKey
      );
      if (!turn.finished && !hasPendingPerm) {
        tgClient.sendChatAction({
          chatId: turn.chatId,
          messageThreadId: turn.messageThreadId,
          action: 'typing',
        }).catch(() => {});
      }
    };
    sendTypingIfWorking();
    turn.typingTimer = setInterval(sendTypingIfWorking, 4500);

    // Run turn asynchronously so Telegram polling stays responsive for permissions & /cancel
    const turnPromise = (async () => {
      try {
        const result = await acpClient.prompt({
          sessionId: turn.sessionId,
          prompt: promptBlocks,
        });
        turn.finished = true;
        await cleanupWorkingStatus(turn);

        const rawAssistantText = turn.assistantChunks.join('');
        const finalText = turn.askedQuestions.length > 0
          ? stripDuplicateAskQuestionText(rawAssistantText, turn.askedQuestions)
          : rawAssistantText.trim();

        if (finalText) {
          const chunks = formatAgentMessageChunks({
            workspaceLabel: turn.projectName,
            text: finalText,
          });
          for (const html of chunks) {
            await tgClient.sendMessage({
              chatId: turn.chatId,
              messageThreadId: turn.messageThreadId,
              html,
              disableNotification: false,
            });
          }
        } else if (turn.askedQuestions.length === 0 && !turn.cancelled) {
          const stopReason = result?.stopReason || 'end_turn';
          const failNote =
            turn.failedTools.length > 0
              ? `\n⚠️ Failed actions: <code>${escapeHtml(turn.failedTools.slice(-3).join(', '))}</code>`
              : '';
          await tgClient.sendMessage({
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            html: `🤖 <b>Antigravity</b> <code>[${escapeHtml(turn.projectName)}]</code>\n<i>Turn finished (${escapeHtml(stopReason)}).</i>${failNote}`,
            disableNotification: true,
          });
        }

        if (turn.askedQuestions.length > 0 && !turn.cancelled) {
          await startQuestionWizard({
            topicKey,
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            sessionId: turn.sessionId,
            projectName: turn.projectName,
            questions: turn.askedQuestions,
          });
        }

        const followUpGuidance = !turn.cancelled ? turn.pendingGuidance : null;
        activeTurns.delete(topicKey);

        if (followUpGuidance && turn.askedQuestions.length === 0) {
          await launchPromptTurn({
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            promptBlocks: [
              {
                type: 'text',
                text: `The user denied the previous tool action and gave these instructions instead:\n${followUpGuidance}`,
              },
            ],
          });
        }
      } catch (err) {
        turn.finished = true;
        await cleanupWorkingStatus(turn);
        activeTurns.delete(topicKey);

        if (turn.cancelled) {
          await tgClient.sendMessage({
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            html: `🛑 <b>Turn cancelled</b> <code>[${escapeHtml(turn.projectName)}]</code>`,
            disableNotification: true,
          }).catch(() => {});
          return;
        }

        const diag = acpClient.getDiagnostics();
        const stderrNote = diag.recentStderr.length > 0
          ? `\n\n<b>Diagnostics:</b>\n<pre>${escapeHtml(diag.recentStderr.slice(-4).join('\n').slice(0, 800))}</pre>`
          : '';
        await tgClient.sendMessage({
          chatId: turn.chatId,
          messageThreadId: turn.messageThreadId,
          html: `❌ <b>Antigravity turn error</b> <code>[${escapeHtml(turn.projectName)}]</code>\n<pre>${escapeHtml(String(err?.message || err).slice(0, 1200))}</pre>${stderrNote}`,
          disableNotification: false,
        }).catch(() => {});
      }
    })();

    turn.promise = turnPromise;
    return { started: true, sessionId: turn.sessionId, turnPromise };
  }

  async function resolvePermissionAction(
    reqId,
    { optionIndex = null, feedback = '', cancelled = false, grantSessionEditsFlag = false } = {}
  ) {
    const rec = pendingPermissions.get(reqId);
    if (!rec) return null;
    pendingPermissions.delete(reqId);

    const isSessionGrant = Boolean(!cancelled && grantSessionEditsFlag && rec.allowSessionEdits);
    let chosen = null;
    if (!cancelled) {
      if (isSessionGrant) {
        chosen = findAllowOption(rec.options);
      } else if (optionIndex != null && rec.options[optionIndex]) {
        chosen = rec.options[optionIndex];
      } else if (feedback) {
        chosen =
          rec.options.find((o) => String(o.kind || '').includes('reject')) ||
          rec.options.find((o) => /deny|reject/i.test(String(o.optionId || o.name || ''))) ||
          null;
      }
    }

    if (cancelled || !chosen) {
      acpClient.respondPermission(rec.rpcId, { cancelled: true });
    } else {
      acpClient.respondPermission(rec.rpcId, { optionId: chosen.optionId });
      if (isSessionGrant) {
        grantSessionEdits(rec.sessionId, rec.chatId, rec.messageThreadId);
      }
    }

    if (feedback) {
      const turn = activeTurns.get(rec.topicKey);
      if (turn) {
        turn.pendingGuidance = feedback;
      }
    }

    const resolution = {
      cancelled: Boolean(cancelled || !chosen),
      optionId: chosen?.optionId ?? '',
      optionName: isSessionGrant
        ? 'Allowed all workspace edits (this session)'
        : (chosen?.name ?? ''),
      optionKind: isSessionGrant ? 'allow_always' : (chosen?.kind ?? ''),
      feedback: feedback || '',
      sessionEditGrant: Boolean(isSessionGrant && chosen),
    };

    if (rec.messageId) {
      const html = formatAcpPermissionHtml({
        workspaceLabel: rec.workspaceLabel,
        toolCall: rec.toolCall,
        resolution,
      });
      await tgClient.editMessageText({
        chatId: rec.chatId,
        messageId: rec.messageId,
        html,
        replyMarkup: { inline_keyboard: [] },
      }).catch(() => {});
    }

    if (isSessionGrant && chosen) {
      const queuedSameSession = Array.from(pendingPermissions.values()).filter(
        (other) => other.sessionId === rec.sessionId && other.allowSessionEdits
      );
      for (const other of queuedSameSession) {
        const otherAllow = findAllowOption(other.options);
        if (!otherAllow) continue;
        const otherIdx = other.options.indexOf(otherAllow);
        await resolvePermissionAction(other.reqId, { optionIndex: otherIdx });
      }
    }

    return resolution;
  }

  // ---- Slash Command Handlers ----

  async function handleCommand(cmd, { chatId, messageThreadId }) {
    const topicKey = makeTopicKey(chatId, messageThreadId);

    switch (cmd.command) {
      case 'start':
      case 'help': {
        const lines = [
          `🤖 <b>TgSync v${escapeHtml(APP_VERSION)} — Telegram-Only Antigravity Host</b>`,
          '',
          'Just type any message (or send a photo) to work in your active Antigravity session.',
          'All permissions, next-action options, plans, and replies happen right here.',
          '',
          '<b>Session &amp; Workspace Commands:</b>',
          '• /status — live diagnostics, workspace, model, mode, context &amp; quotas',
          '• /limits — live Gemini &amp; Claude/GPT quotas &amp; reset timers (zero tokens)',
          '• /project [name|path] — list or switch workspace directory',
          '• /sessions — list &amp; resume recent Antigravity sessions',
          '• /new — start a fresh session in the current workspace',
          '• /cancel — abort the running turn &amp; pending prompts',
          '',
          '<b>Controls:</b>',
          '• /model — switch AI model',
          '• /mode — switch permission mode (<code>default</code> / <code>accept-edits</code> / <code>plan</code>)',
          '• /effort — switch thinking effort level',
          '• /verbose — set tool updates (<code>compact</code> / <code>quiet</code> / <code>verbose</code>)',
          '',
          '<i>Native Antigravity commands like /plan, /compact, /goal, /grill-me pass straight through to the agent.</i>',
        ];
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: lines.join('\n'),
          disableNotification: true,
        });
        return { handled: true, command: cmd.command };
      }

      case 'status': {
        const diag = acpClient.getDiagnostics();
        const binding = getTopicBinding(chatId, messageThreadId, stateDir);
        const cwd = binding?.cwd || resolveInitialCwd(chatId, messageThreadId);
        const projectName = path.basename(cwd) || cwd;
        const turn = activeTurns.get(topicKey);
        const topicPerms = Array.from(pendingPermissions.values()).filter((p) => p.topicKey === topicKey);
        const usage = binding?.usage;
        const usageStr =
          usage && usage.size > 0
            ? `${formatTokenCount(usage.used)} / ${formatTokenCount(usage.size)} (${((usage.used / usage.size) * 100).toFixed(1)}%)`
            : 'n/a';

        let quotaSummary = 'n/a';
        try {
          const snap = await limits.getLimits({ timeoutMs: 8000 });
          quotaSummary = formatLimitsCompactSummary(snap);
        } catch {
          quotaSummary = 'unavailable (run /limits)';
        }

        const editsUnlocked = isSessionEditGrantActive(binding?.sessionId, binding);
        const lines = [
          `📊 <b>TgSync Status</b> <code>v${escapeHtml(APP_VERSION)}</code>`,
          '',
          `<b>ACP Engine:</b> ${diag.alive ? `✅ Running (PID ${diag.pid})` : '⏸ Idle (starts on demand)'}${diag.serverInfo?.version ? ` · <code>agy acp ${escapeHtml(diag.serverInfo.version)}</code>` : ''}`,
          `<b>Runtime:</b> <code>Node ${escapeHtml(process.version)}</code> · <code>${escapeHtml(process.platform)}</code>`,
          `<b>Workspace:</b> <code>${escapeHtml(projectName)}</code> (<code>${escapeHtml(cwd)}</code>)`,
          `<b>Session:</b> <code>#${escapeHtml(shortId(binding?.sessionId))}</code>${binding?.title ? ` — ${escapeHtml(binding.title)}` : ''}`,
          `<b>State:</b> ${turn ? `⏳ Running (${Math.floor((Date.now() - turn.startedAt) / 1000)}s)` : '🟢 Idle'}${topicPerms.length > 0 ? ` · 🛡 ${topicPerms.length} pending approval` : ''}`,
          `<b>Model:</b> <code>${escapeHtml(binding?.model || config.acp?.defaultModel || 'server default')}</code> · <b>Effort:</b> <code>${escapeHtml(binding?.thoughtLevel || 'default')}</code>`,
          `<b>Mode:</b> <code>${escapeHtml(binding?.mode || config.acp?.defaultMode || 'default')}</code>${editsUnlocked ? ' (🔓 <i>edits unlocked this session</i>)' : ''} · <b>Verbosity:</b> <code>${escapeHtml(getVerbosity(topicKey, binding))}</code>`,
          `<b>Context:</b> <code>${escapeHtml(usageStr)}</code>`,
          `<b>Quotas:</b> <code>${escapeHtml(quotaSummary)}</code>`,
        ];

        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: lines.join('\n'),
          disableNotification: true,
        });
        return { handled: true, command: 'status' };
      }

      case 'limits': {
        const forceRefresh = /^(refresh|--refresh|-r|live|force)$/i.test(cmd.args);
        if (typeof tgClient.sendChatAction === 'function') {
          tgClient.sendChatAction({ chatId, messageThreadId, action: 'typing' }).catch(() => {});
        }
        try {
          const snap = await limits.getLimits({ forceRefresh });
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: formatLimitsTelegramHtml(snap),
            replyMarkup: buildLimitsKeyboard(),
            disableNotification: true,
          });
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed to fetch Antigravity quotas:</b> <code>${escapeHtml(err?.message || err)}</code>`,
            replyMarkup: buildLimitsKeyboard(),
            disableNotification: true,
          });
        }
        return { handled: true, command: 'limits' };
      }

      case 'cancel': {
        const turn = activeTurns.get(topicKey);
        const topicPerms = Array.from(pendingPermissions.values()).filter((p) => p.topicKey === topicKey);
        for (const perm of topicPerms) {
          await resolvePermissionAction(perm.reqId, { cancelled: true });
        }
        const qId = topicActiveQuestion.get(topicKey);
        if (qId) {
          pendingQuestions.delete(qId);
          topicActiveQuestion.delete(topicKey);
        }

        if (turn) {
          turn.cancelled = true;
          turn.pendingGuidance = null;
          await acpClient.cancel({ sessionId: turn.sessionId });
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '🛑 <b>Cancellation requested…</b>',
            disableNotification: true,
          });
        } else {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: 'ℹ️ <b>Nothing is currently running in this chat.</b>',
            disableNotification: true,
          });
        }
        return { handled: true, command: 'cancel' };
      }

      case 'new': {
        if (activeTurns.has(topicKey)) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '⏳ A turn is currently running. Run /cancel first before starting a new session.',
            disableNotification: true,
          });
          return { handled: true, command: 'new' };
        }
        try {
          const info = await ensureSession(chatId, messageThreadId, { forceNew: true });
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html:
              `🚀 <b>New Antigravity Session</b> <code>[${escapeHtml(info.projectName)}]</code>\n` +
              `<b>Session:</b> <code>#${escapeHtml(shortId(info.sessionId))}</code>\n` +
              `<b>Workspace:</b> <code>${escapeHtml(info.cwd)}</code>\n` +
              `<b>Mode:</b> <code>${escapeHtml(info.binding?.mode || config.acp?.defaultMode || 'default')}</code>`,
            disableNotification: true,
          });
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed to create session:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          });
        }
        return { handled: true, command: 'new' };
      }

      case 'project': {
        if (cmd.args) {
          const resolved = resolveWorkspaceInput(cmd.args, config);
          if (!resolved) {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `❌ <b>Workspace not found:</b> <code>${escapeHtml(cmd.args)}</code>\nRun /project without arguments to pick from available folders.`,
              disableNotification: true,
            });
            return { handled: true, command: 'project' };
          }
          const info = await ensureSession(chatId, messageThreadId, {
            forceNew: true,
            overrideCwd: resolved.path,
          });
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html:
              `📂 <b>Switched Workspace</b> → <code>${escapeHtml(info.projectName)}</code>\n` +
              `<b>Path:</b> <code>${escapeHtml(info.cwd)}</code>\n` +
              `<b>Session:</b> <code>#${escapeHtml(shortId(info.sessionId))}</code>`,
            disableNotification: true,
          });
          return { handled: true, command: 'project' };
        }

        const workspaces = discoverWorkspaces(config).slice(0, 16);
        if (workspaces.length === 0) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `📂 No workspaces found under <code>${escapeHtml(config.acp?.projectsRoot || '')}</code>. Pass a path: <code>/project /path/to/repo</code>`,
            disableNotification: true,
          });
          return { handled: true, command: 'project' };
        }

        pruneOldMenus();
        const menuId = crypto.randomBytes(4).toString('hex');
        menuCache.set(menuId, { createdAt: Date.now(), chatId: String(chatId), messageThreadId, items: workspaces });
        const currentCwd = resolveInitialCwd(chatId, messageThreadId);
        const rows = workspaces.map((ws, idx) => [
          {
            text: `${ws.path === currentCwd ? '✅ ' : '📂 '}${ws.name}`,
            callback_data: `ac:proj:${menuId}:${idx}`,
          },
        ]);

        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `📂 <b>Choose Project Workspace</b>\n<i>Current:</i> <code>${escapeHtml(currentCwd)}</code>`,
          replyMarkup: { inline_keyboard: rows },
          disableNotification: true,
        });
        return { handled: true, command: 'project' };
      }

      case 'sessions': {
        try {
          const res = await acpClient.listSessions();
          const sessions = (Array.isArray(res?.sessions) ? res.sessions : []).slice(0, 10);
          if (sessions.length === 0) {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: 'ℹ️ No saved Antigravity sessions found. Send any message or run /new to start one.',
              disableNotification: true,
            });
            return { handled: true, command: 'sessions' };
          }

          pruneOldMenus();
          const menuId = crypto.randomBytes(4).toString('hex');
          menuCache.set(menuId, { createdAt: Date.now(), chatId: String(chatId), messageThreadId, items: sessions });
          const binding = getTopicBinding(chatId, messageThreadId, stateDir);

          const rows = sessions.map((s, idx) => {
            const activeMark = binding?.sessionId === s.sessionId ? '✅ ' : '';
            const wsName = s.cwd ? path.basename(s.cwd) : 'global';
            const title = String(s.title || shortId(s.sessionId)).trim();
            const label = `${activeMark}[${wsName}] ${title}`;
            return [
              {
                text: label.length > 56 ? `${label.slice(0, 53)}…` : label,
                callback_data: `ac:sess:${menuId}:${idx}`,
              },
            ];
          });

          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '🗂 <b>Recent Antigravity Sessions</b>\n<i>Tap a session to resume it in this chat:</i>',
            replyMarkup: { inline_keyboard: rows },
            disableNotification: true,
          });
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed to list sessions:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          });
        }
        return { handled: true, command: 'sessions' };
      }

      case 'model':
      case 'mode':
      case 'effort': {
        const configId = cmd.command === 'effort' ? 'thought_level' : cmd.command;
        try {
          const info = await ensureSession(chatId, messageThreadId);
          let options = topicConfigOptions.get(topicKey) ?? [];
          if (options.length === 0) {
            const probe = await acpClient.setConfigOption({
              sessionId: info.sessionId,
              configId: 'mode',
              value: info.binding?.mode || config.acp?.defaultMode || 'default',
            });
            if (Array.isArray(probe?.configOptions)) {
              options = probe.configOptions;
              updateConfigMetadata(topicKey, chatId, messageThreadId, options);
            }
          }

          const optGroup = findConfigOption(options, configId);
          if (!optGroup || !Array.isArray(optGroup.options) || optGroup.options.length === 0) {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `ℹ️ No selectable options available for <code>${escapeHtml(configId)}</code> on the current model.`,
              disableNotification: true,
            });
            return { handled: true, command: cmd.command };
          }

          if (cmd.args) {
            const match = optGroup.options.find(
              (o) =>
                o.value.toLowerCase() === cmd.args.toLowerCase() ||
                o.name.toLowerCase() === cmd.args.toLowerCase()
            );
            if (!match) {
              await tgClient.sendMessage({
                chatId,
                messageThreadId,
                html: `❌ Unknown ${escapeHtml(optGroup.name)}: <code>${escapeHtml(cmd.args)}</code>. Run /${cmd.command} to choose from buttons.`,
                disableNotification: true,
              });
              return { handled: true, command: cmd.command };
            }
            const res = await acpClient.setConfigOption({
              sessionId: info.sessionId,
              configId,
              value: match.value,
            });
            if (Array.isArray(res?.configOptions)) {
              updateConfigMetadata(topicKey, chatId, messageThreadId, res.configOptions);
            }
            let revokeNote = '';
            if (configId === 'mode' && (match.value === 'default' || match.value === 'plan')) {
              const hadGrant = isSessionEditGrantActive(
                info.sessionId,
                getTopicBinding(chatId, messageThreadId, stateDir)
              );
              revokeSessionEdits(info.sessionId, chatId, messageThreadId);
              if (hadGrant) {
                revokeNote = ' (🔒 session file-edit grant revoked)';
              }
            }
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `✅ <b>${escapeHtml(optGroup.name)}</b> set to <code>${escapeHtml(match.name)}</code>${revokeNote}`,
              disableNotification: true,
            });
            return { handled: true, command: cmd.command };
          }

          pruneOldMenus();
          const menuId = crypto.randomBytes(4).toString('hex');
          menuCache.set(menuId, {
            createdAt: Date.now(),
            chatId: String(chatId),
            messageThreadId,
            configId,
            groupName: optGroup.name,
            sessionId: info.sessionId,
            items: optGroup.options,
          });

          const rows = optGroup.options.map((o, idx) => [
            {
              text: `${o.value === optGroup.currentValue ? '✅ ' : ''}${o.name}`,
              callback_data: `ac:cfg:${menuId}:${idx}`,
            },
          ]);

          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `⚙️ <b>Select ${escapeHtml(optGroup.name)}</b>\n<i>Current:</i> <code>${escapeHtml(optGroup.currentValue || 'default')}</code>`,
            replyMarkup: { inline_keyboard: rows },
            disableNotification: true,
          });
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed to update ${escapeHtml(cmd.command)}:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          });
        }
        return { handled: true, command: cmd.command };
      }

      case 'verbose': {
        const binding = getTopicBinding(chatId, messageThreadId, stateDir);
        const current = getVerbosity(topicKey, binding);
        const choices = [
          { value: 'compact', label: 'Compact (1 live "Working…" status line)' },
          { value: 'quiet', label: 'Quiet (replies, options, permissions & errors only)' },
          { value: 'verbose', label: 'Verbose (individual tool call log lines)' },
        ];

        if (cmd.args && ['compact', 'quiet', 'verbose'].includes(cmd.args.toLowerCase())) {
          const val = cmd.args.toLowerCase();
          upsertTopicBinding(chatId, messageThreadId, { verbosity: val }, stateDir);
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `✅ Tool activity verbosity set to <code>${escapeHtml(val)}</code>.`,
            disableNotification: true,
          });
          return { handled: true, command: 'verbose' };
        }

        const rows = choices.map((c) => [
          {
            text: `${c.value === current ? '✅ ' : ''}${c.label}`,
            callback_data: `ac:verb:${c.value}`,
          },
        ]);

        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `🔊 <b>Tool Activity Verbosity</b>\n<i>Current:</i> <code>${escapeHtml(current)}</code>`,
          replyMarkup: { inline_keyboard: rows },
          disableNotification: true,
        });
        return { handled: true, command: 'verbose' };
      }

      default:
        return { handled: false };
    }
  }

  // ---- Update Dispatchers ----

  async function handleCallbackQuery(cq) {
    const dataStr = String(cq?.data ?? '');
    const chat = cq?.message?.chat;
    const from = cq?.from;
    const chatId = chat?.id != null ? String(chat.id) : '';
    const messageThreadId = cq?.message?.message_thread_id != null ? Number(cq.message.message_thread_id) : null;
    const messageId = cq?.message?.message_id ?? null;

    if (!isAuthorizedTelegramSender({ chat, from }, config)) {
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: '⛔ Unauthorized user or chat',
        showAlert: true,
      }).catch(() => {});
      return { handled: true, reason: 'unauthorized' };
    }

    // 1. ACP Permission decision: ap:<reqId>:<optIdx|session_edits>
    if (dataStr.startsWith('ap:')) {
      const [, reqId, idxStr] = dataStr.split(':');
      const rec = pendingPermissions.get(reqId);
      if (!rec) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Permission already resolved or expired',
        }).catch(() => {});
        return { handled: true, reason: 'expired' };
      }
      if (idxStr === 'session_edits') {
        if (!rec.allowSessionEdits) {
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: '⚠️ Session edit grant is not allowed for this action',
            showAlert: true,
          }).catch(() => {});
          return { handled: true, reason: 'not_eligible' };
        }
        const res = await resolvePermissionAction(reqId, { grantSessionEditsFlag: true });
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '🔓 Allowed all workspace edits (this session)',
        }).catch(() => {});
        return { handled: true, kind: 'permission_session_edits', resolution: res };
      }
      const optIdx = Number.parseInt(idxStr, 10);
      const res = await resolvePermissionAction(reqId, { optionIndex: optIdx });
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: res?.optionName ? `Selected: ${res.optionName}` : 'Resolved',
      }).catch(() => {});
      return { handled: true, kind: 'permission', resolution: res };
    }

    // 2. ACP Interactive Question option: aq:<questionId>:<optIdx|submit>
    if (dataStr.startsWith('aq:')) {
      const [, questionId, action] = dataStr.split(':');
      const wizard = pendingQuestions.get(questionId);
      if (!wizard) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Question already answered or expired',
        }).catch(() => {});
        return { handled: true, reason: 'expired' };
      }
      const q = wizard.questions[wizard.currentIndex];
      const options = Array.isArray(q?.options) ? q.options : [];
      const isMulti = Boolean(q?.is_multi_select);

      if (action === 'submit') {
        if (wizard.selectedIndices.length === 0) {
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: 'Select at least one option first',
            showAlert: false,
          }).catch(() => {});
          return { handled: true, kind: 'question_empty' };
        }
        const chosen = wizard.selectedIndices
          .sort((a, b) => a - b)
          .map((i) => options[i])
          .filter(Boolean)
          .join(', ');
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '✅ Submitted',
        }).catch(() => {});
        await advanceQuestionWizard(wizard, chosen);
        return { handled: true, kind: 'question_submit', answer: chosen };
      }

      const idx = Number.parseInt(action, 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= options.length) {
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: 'Invalid option' }).catch(() => {});
        return { handled: true };
      }

      if (isMulti) {
        const pos = wizard.selectedIndices.indexOf(idx);
        if (pos === -1) wizard.selectedIndices.push(idx);
        else wizard.selectedIndices.splice(pos, 1);

        const html = formatAcpQuestionHtml({
          workspaceLabel: wizard.projectName,
          question: q,
          questionIndex: wizard.currentIndex,
          totalQuestions: wizard.questions.length,
          selectedIndices: wizard.selectedIndices,
        });
        const replyMarkup = buildAcpQuestionKeyboard(wizard.questionId, q, wizard.selectedIndices);
        if (wizard.messageId) {
          await tgClient.editMessageText({
            chatId: wizard.chatId,
            messageId: wizard.messageId,
            html,
            replyMarkup,
          }).catch(() => {});
        }
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: 'Updated selection' }).catch(() => {});
        return { handled: true, kind: 'question_toggle' };
      }

      const chosenText = String(options[idx]);
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: `✅ ${chosenText.slice(0, 40)}`,
      }).catch(() => {});
      await advanceQuestionWizard(wizard, chosenText);
      return { handled: true, kind: 'question_select', answer: chosenText };
    }

    // 3. ACP Control Menus: ac:<subkind>:...
    if (dataStr.startsWith('ac:')) {
      const parts = dataStr.split(':');
      const subkind = parts[1];

      if (subkind === 'limits') {
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '🔄 Refreshing quotas…' }).catch(() => {});
        try {
          const snap = await limits.getLimits({ forceRefresh: true });
          const html = formatLimitsTelegramHtml(snap);
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html,
              replyMarkup: buildLimitsKeyboard(),
            }).catch(() => {});
          } else {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html,
              replyMarkup: buildLimitsKeyboard(),
              disableNotification: true,
            }).catch(() => {});
          }
        } catch (err) {
          const errHtml = `❌ <b>Failed to refresh Antigravity quotas:</b> <code>${escapeHtml(err?.message || err)}</code>`;
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html: errHtml,
              replyMarkup: buildLimitsKeyboard(),
            }).catch(() => {});
          } else {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: errHtml,
              replyMarkup: buildLimitsKeyboard(),
              disableNotification: true,
            }).catch(() => {});
          }
        }
        return { handled: true, kind: 'limits_refresh' };
      }

      if (subkind === 'verb') {
        const val = parts[2];
        if (['compact', 'quiet', 'verbose'].includes(val)) {
          upsertTopicBinding(chatId, messageThreadId, { verbosity: val }, stateDir);
          await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: `Verbosity: ${val}` }).catch(() => {});
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html: `✅ Tool activity verbosity set to <code>${escapeHtml(val)}</code>.`,
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          }
        }
        return { handled: true, kind: 'verbosity' };
      }

      const menuId = parts[2];
      const idx = Number.parseInt(parts[3], 10);
      const menu = menuCache.get(menuId);
      if (!menu || !Number.isInteger(idx) || !menu.items?.[idx]) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Menu expired — run the command again',
        }).catch(() => {});
        return { handled: true, reason: 'expired' };
      }

      if (subkind === 'proj') {
        const ws = menu.items[idx];
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: `Switching to ${ws.name}…` }).catch(() => {});
        try {
          const info = await ensureSession(chatId, messageThreadId, {
            forceNew: true,
            overrideCwd: ws.path,
          });
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html:
                `📂 <b>Active Workspace:</b> <code>${escapeHtml(info.projectName)}</code>\n` +
                `<b>Path:</b> <code>${escapeHtml(info.cwd)}</code>\n` +
                `<b>Session:</b> <code>#${escapeHtml(shortId(info.sessionId))}</code>`,
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          }
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed switching project:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          }).catch(() => {});
        }
        return { handled: true, kind: 'project' };
      }

      if (subkind === 'sess') {
        const sess = menu.items[idx];
        const topicKey = makeTopicKey(chatId, messageThreadId);
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: 'Resuming session…' }).catch(() => {});
        const cwd = sess.cwd && fs.existsSync(sess.cwd) ? sess.cwd : resolveInitialCwd(chatId, messageThreadId);
        resumingSessions.add(sess.sessionId);
        try {
          const prevBinding = getTopicBinding(chatId, messageThreadId, stateDir);
          const keepGrant =
            prevBinding?.editGrantSessionId && prevBinding.editGrantSessionId === sess.sessionId;
          const res = await acpClient.resumeSession({ sessionId: sess.sessionId, cwd });
          liveSessions.add(sess.sessionId);
          sessionToTopic.set(sess.sessionId, topicKey);
          if (keepGrant) {
            sessionEditGrants.add(sess.sessionId);
          }
          upsertTopicBinding(
            chatId,
            messageThreadId,
            {
              sessionId: sess.sessionId,
              cwd,
              projectName: path.basename(cwd) || cwd,
              editGrantSessionId: keepGrant ? sess.sessionId : '',
              title: sess.title || '',
            },
            stateDir
          );
          if (Array.isArray(res?.configOptions)) {
            updateConfigMetadata(topicKey, chatId, messageThreadId, res.configOptions);
          }
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html:
                `🔄 <b>Resumed Session</b> <code>#${escapeHtml(shortId(sess.sessionId))}</code>\n` +
                `<b>Workspace:</b> <code>${escapeHtml(path.basename(cwd) || cwd)}</code>\n` +
                (sess.title ? `<b>Title:</b> ${escapeHtml(sess.title)}` : ''),
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          }
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed to resume session:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          }).catch(() => {});
        } finally {
          resumingSessions.delete(sess.sessionId);
        }
        return { handled: true, kind: 'resume_session' };
      }

      if (subkind === 'cfg') {
        const opt = menu.items[idx];
        const topicKey = makeTopicKey(chatId, messageThreadId);
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: `Setting ${opt.name}…` }).catch(() => {});
        try {
          const res = await acpClient.setConfigOption({
            sessionId: menu.sessionId,
            configId: menu.configId,
            value: opt.value,
          });
          if (Array.isArray(res?.configOptions)) {
            updateConfigMetadata(topicKey, chatId, messageThreadId, res.configOptions);
          }
          let revokeNote = '';
          if (menu.configId === 'mode' && (opt.value === 'default' || opt.value === 'plan')) {
            const hadGrant = isSessionEditGrantActive(
              menu.sessionId,
              getTopicBinding(chatId, messageThreadId, stateDir)
            );
            revokeSessionEdits(menu.sessionId, chatId, messageThreadId);
            if (hadGrant) {
              revokeNote = ' (🔒 session file-edit grant revoked)';
            }
          }
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html: `✅ <b>${escapeHtml(menu.groupName || menu.configId)}</b> set to <code>${escapeHtml(opt.name)}</code>${revokeNote}`,
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          }
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed updating ${escapeHtml(menu.configId)}:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          }).catch(() => {});
        }
        return { handled: true, kind: 'config_option' };
      }
    }

    return { handled: false };
  }

  async function handleMessage(msg) {
    if (!msg || msg.from?.is_bot) return { handled: false, reason: 'bot' };

    if (!isAuthorizedTelegramSender({ chat: msg.chat, from: msg.from }, config)) {
      const chatType = String(msg.chat?.type ?? '');
      const chatId = String(msg.chat?.id ?? '');
      const knownChats = getKnownChatIds(config);
      if ((chatType === 'group' || chatType === 'supergroup') && knownChats.has(chatId)) {
        console.error(
          `[tgsync] Ignored unauthorized message in chat ${chatId} from user ${msg.from?.id}. Configure TELEGRAM_ALLOWED_USER_IDS in .env.`
        );
      }
      return { handled: false, reason: 'unauthorized' };
    }

    const chatId = String(msg.chat.id);
    const messageThreadId = msg.message_thread_id != null ? Number(msg.message_thread_id) : null;
    const topicKey = makeTopicKey(chatId, messageThreadId);
    const text = String(msg.text ?? msg.caption ?? '').trim();

    // 1. Reply to a pending permission card -> approve ('yes') or reject + guide agent
    const replyToId = msg.reply_to_message?.message_id ?? null;
    if (replyToId && text) {
      for (const perm of pendingPermissions.values()) {
        if (perm.messageId === replyToId && String(perm.chatId) === chatId) {
          const isApprove = /^(y|yes|ok|approve|allow|proceed)$/i.test(text);
          if (isApprove) {
            const allowIdx = perm.options.findIndex((o) => String(o.kind || '').includes('allow'));
            await resolvePermissionAction(perm.reqId, { optionIndex: allowIdx >= 0 ? allowIdx : 0 });
          } else {
            await resolvePermissionAction(perm.reqId, { feedback: text });
          }
          return { handled: true, kind: 'permission_reply' };
        }
      }
    }

    // 2. Built-in TgSync slash commands
    const slash = parseSlashCommand(text);
    if (slash && (slash.command === 'start' || BUILTIN_COMMANDS.has(slash.command))) {
      return handleCommand(slash, { chatId, messageThreadId });
    }

    // 3. Free-text answer to an active ask_question wizard (either direct reply or normal chat message)
    const activeQid = topicActiveQuestion.get(topicKey);
    if (activeQid && text && !slash) {
      const wizard = pendingQuestions.get(activeQid);
      if (wizard) {
        await advanceQuestionWizard(wizard, text);
        return { handled: true, kind: 'question_text_answer' };
      }
    }

    // 4. Photo prompt (with optional caption) or standard text / native Antigravity slash command prompt
    const promptBlocks = [];

    if (Array.isArray(msg.photo) && msg.photo.length > 0 && tgClient.getFile && tgClient.downloadFileBuffer) {
      try {
        const largest = msg.photo[msg.photo.length - 1];
        const fileMeta = await tgClient.getFile({ fileId: largest.file_id });
        if (fileMeta?.file_path) {
          const buf = await tgClient.downloadFileBuffer({ filePath: fileMeta.file_path });
          promptBlocks.push({
            type: 'image',
            mimeType: 'image/jpeg',
            data: buf.toString('base64'),
          });
        }
      } catch (err) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `⚠️ <b>Could not download image from Telegram:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          disableNotification: true,
        }).catch(() => {});
        if (!text) return { handled: false, reason: 'photo_error' };
      }
    }

    if (text) {
      promptBlocks.push({ type: 'text', text });
    } else if (promptBlocks.length > 0) {
      promptBlocks.push({ type: 'text', text: 'Analyze this image and help me with it.' });
    } else {
      return { handled: false, reason: 'empty' };
    }

    return launchPromptTurn({ chatId, messageThreadId, promptBlocks });
  }

  async function processTelegramUpdate(update) {
    if (update?.callback_query) {
      return handleCallbackQuery(update.callback_query);
    }
    if (update?.message) {
      return handleMessage(update.message);
    }
    return { handled: false };
  }

  async function shutdown() {
    for (const [reqId] of pendingPermissions) {
      await resolvePermissionAction(reqId, { cancelled: true }).catch(() => {});
    }
    for (const turn of activeTurns.values()) {
      turn.cancelled = true;
      await cleanupWorkingStatus(turn).catch(() => {});
      await acpClient.cancel({ sessionId: turn.sessionId }).catch(() => {});
    }
    activeTurns.clear();
    await acpClient.close();
  }

  return {
    processTelegramUpdate,
    handleMessage,
    handleCallbackQuery,
    handleSessionUpdate,
    handlePermissionRequest,
    ensureSession,
    shutdown,
    _internal: {
      activeTurns,
      pendingPermissions,
      sessionEditGrants,
      pendingQuestions,
      topicActiveQuestion,
      liveSessions,
      sessionToTopic,
    },
  };
}

export async function runAcpDaemon(
  config,
  {
    tgClient: providedTgClient = null,
    acpClient: providedAcpClient = null,
    limitsProvider: providedLimitsProvider = null,
    signal = null,
  } = {}
) {
  if (!config.botToken) {
    throw new Error('TELEGRAM_BOT_TOKEN is missing. Run `npm run setup` first.');
  }

  const tgClient = providedTgClient ?? createTelegramClient(config.botToken);
  const acpClient =
    providedAcpClient ??
    new AcpClient({
      agyBin: config.acp?.agyBin || 'agy',
      sandbox: Boolean(config.acp?.sandbox),
      clientInfo: { name: 'tgsync', version: config.version || APP_VERSION },
    });

  const stateDir = config.stateDir;
  ensureStateDirs(stateDir);

  const lockFile = path.join(stateDir, 'poller.lock');
  const offsetFile = path.join(stateDir, 'offset.json');
  const pidFile = path.join(stateDir, 'daemon.pid');

  // Pre-warm ACP server so startup errors surface immediately
  const initInfo = await acpClient.ensureReady();
  const serverVersion = initInfo?.agentInfo?.version || acpClient.serverInfo?.version || '';
  console.error(
    `[tgsync] Connected to Antigravity ACP Server${serverVersion ? ` v${serverVersion}` : ''} ` +
    `(mode=${config.acp?.defaultMode || 'default'}, verbosity=${config.acp?.verbosity || 'compact'})`
  );

  // Register Telegram slash-command autocomplete menu (best-effort)
  if (typeof tgClient.setMyCommands === 'function') {
    await tgClient.setMyCommands({ commands: BOT_COMMANDS }).catch((err) => {
      console.error('[tgsync] Could not register Telegram bot commands:', err?.message || err);
    });
  }

  writeDaemonPid(
    {
      pid: process.pid,
      engine: 'acp',
      lsAddress: serverVersion ? `agy-acp:${serverVersion}` : 'agy-acp',
      model: config.acp?.defaultModel || 'default',
    },
    pidFile
  );

  const controller = createAcpTelegramController({
    config,
    tgClient,
    acpClient,
    limitsProvider: providedLimitsProvider,
  });

  let stopping = Boolean(signal?.aborted);
  const onStop = () => {
    stopping = true;
  };
  if (signal) signal.addEventListener('abort', onStop, { once: true });
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);

  let holdsLock = false;
  let primedOffset = false;
  let printedLockNotice = false;

  try {
    while (!stopping) {
      if (!holdsLock) {
        holdsLock = tryAcquirePollerLock(lockFile);
      } else {
        holdsLock = refreshPollerLock(lockFile);
      }

      if (!holdsLock) {
        if (!printedLockNotice) {
          console.error('[tgsync] Waiting for poller.lock (another TgSync instance may be running)...');
          printedLockNotice = true;
        }
        await sleep(300);
        continue;
      }
      printedLockNotice = false;

      if (!primedOffset && readOffset(offsetFile) === null) {
        try {
          const initial = await tgClient.getUpdates({ offset: -1, timeoutSeconds: 0 });
          if (Array.isArray(initial) && initial.length > 0) {
            saveOffset(offsetFile, initial[initial.length - 1].update_id + 1);
          }
        } catch {
          // Non-fatal
        }
        primedOffset = true;
      }

      const offset = readOffset(offsetFile);
      try {
        const updates = await tgClient.getUpdates({
          offset,
          timeoutSeconds: config.acp?.pollTimeoutSeconds ?? 10,
          allowedUpdates: ['callback_query', 'message', 'my_chat_member'],
        });

        if (Array.isArray(updates) && updates.length > 0) {
          saveOffset(offsetFile, updates[updates.length - 1].update_id + 1);
          for (const update of updates) {
            if (stopping) break;
            await controller.processTelegramUpdate(update).catch((err) => {
              console.error('[tgsync] Update handling error:', err?.message || err);
            });
          }
        }
      } catch (err) {
        const isConflict =
          err?.statusCode === 409 ||
          err?.errorCode === 409 ||
          /Conflict:/i.test(String(err?.message ?? ''));
        if (isConflict) {
          console.error('[tgsync] Telegram 409 Conflict — yielding lock briefly...');
          releasePollerLock(lockFile);
          holdsLock = false;
          await sleep(2000);
        } else {
          console.error('[tgsync] Telegram poll error:', err?.message || err);
          await sleep(1000);
        }
      }
    }
  } finally {
    process.removeListener('SIGINT', onStop);
    process.removeListener('SIGTERM', onStop);
    if (signal) signal.removeEventListener('abort', onStop);
    await controller.shutdown().catch(() => {});
    if (holdsLock) releasePollerLock(lockFile);
    removeDaemonPid(process.pid, pidFile);
  }
}

export { BOT_COMMANDS };
