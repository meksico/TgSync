import path from 'node:path';
import { escapeHtml, formatRichTelegramChunks } from './markdown.mjs';

export { escapeHtml };

function truncateText(str, maxChars) {
  const text = String(str ?? '');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n… (truncated, ${text.length - maxChars} more chars)`;
}

function stripHtmlTags(html) {
  return String(html ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function formatWorkspaceTag(workspaceLabel) {
  const label = String(workspaceLabel ?? '').trim();
  return label ? ` <code>[${escapeHtml(label)}]</code>` : '';
}

export function formatConfirmationHtml(evaluation, resolution = null) {
  const { reasons = [], details = {} } = evaluation;
  const workspaces = (details.workspacePaths ?? [])
    .map((p) => path.basename(p) || p)
    .join(', ') || 'global';

  const lines = [
    '🛡 <b>Antigravity Confirmation Request</b>',
    '',
    `<b>Workspace:</b> <code>${escapeHtml(workspaces)}</code>`,
    `<b>Tool:</b> <code>${escapeHtml(details.toolName || 'unknown')}</code>`,
  ];

  if (reasons.length === 1) {
    lines.push(`<b>Reason:</b> ${escapeHtml(reasons[0].label)}`);
  } else if (reasons.length > 1) {
    lines.push('<b>Reasons:</b>');
    for (const r of reasons) {
      lines.push(`  • ${escapeHtml(r.label)}`);
    }
  }

  if (details.summary) {
    lines.push(`<b>Summary:</b> ${escapeHtml(details.summary)}`);
  }

  if (details.kind === 'command') {
    const cmdText = truncateText(details.commandLine || '(empty command)', 2200);
    lines.push('', `<pre>${escapeHtml(cmdText)}</pre>`);
  } else if (details.kind === 'file') {
    lines.push(`<b>Path:</b> <code>${escapeHtml(details.targetPath || '')}</code>`);
    if (details.preview) {
      const previewText = truncateText(details.preview, 1500);
      lines.push('', `<pre>${escapeHtml(previewText)}</pre>`);
    }
  }

  lines.push('');
  if (!resolution) {
    lines.push(
      '<i>Tap a button below, or reply to this message with instructions to reject &amp; guide the agent.</i>'
    );
  } else {
    lines.push(formatResolutionFooter(resolution));
  }

  return lines.join('\n');
}

function formatResolutionFooter(resolution) {
  const timeStr = new Date().toLocaleTimeString('en-GB', { hour12: false });
  switch (resolution.outcome) {
    case 'approve':
      if (resolution.via === 'session_grant' && resolution.grant?.value) {
        return `🔓 <b>Approved for session</b> (<code>${escapeHtml(resolution.grant.value)}</code>) at ${timeStr}`;
      }
      return `✅ <b>Approved via Telegram</b> at ${timeStr}`;
    case 'deny':
      if (resolution.customReason) {
        return `❌ <b>Denied via Telegram</b> at ${timeStr}\n<b>Feedback:</b> <i>${escapeHtml(truncateText(resolution.customReason, 300))}</i>`;
      }
      return `❌ <b>Denied via Telegram</b> at ${timeStr}`;
    case 'ide':
      return `🖥 <b>Deferred to Antigravity IDE</b> at ${timeStr}`;
    case 'timeout':
      return resolution.fallback === 'deny'
        ? `⏳ <b>Timed out</b> — blocked automatically at ${timeStr}`
        : `⏳ <b>Timed out</b> — deferred to Antigravity IDE at ${timeStr}`;
    default:
      return `ℹ️ <b>Resolved</b> at ${timeStr}`;
  }
}

export function formatSessionStartHtml({ workspaceLabel, conversationId, modelName }) {
  const shortId = conversationId ? conversationId.slice(0, 8) : 'unknown';
  const lines = [
    `🚀 <b>New Antigravity Session</b>${formatWorkspaceTag(workspaceLabel)}`,
    `<b>Session:</b> <code>${escapeHtml(shortId)}</code>`,
  ];
  if (modelName) {
    lines.push(`<b>Model:</b> <code>${escapeHtml(modelName)}</code>`);
  }
  return lines.join('\n');
}

export function formatUserMessageChunks({ workspaceLabel, text }) {
  const header = `👤 <b>You</b>${formatWorkspaceTag(workspaceLabel)}`;
  return formatRichTelegramChunks(header, text);
}

export function formatAgentMessageChunks({ workspaceLabel, text }) {
  const header = `🤖 <b>Antigravity</b>${formatWorkspaceTag(workspaceLabel)}`;
  return formatRichTelegramChunks(header, text);
}

export function formatThinkingChunks({ workspaceLabel, text }) {
  const header = `💭 <b>Thinking</b>${formatWorkspaceTag(workspaceLabel)}`;
  return formatRichTelegramChunks(header, text);
}

export function formatQuestionHtml({ workspaceLabel, questions }) {
  const list = Array.isArray(questions) ? questions : [];
  const lines = [`❓ <b>Antigravity Question</b>${formatWorkspaceTag(workspaceLabel)}`];
  list.forEach((q, idx) => {
    const qText = String(q?.question ?? '').trim();
    if (!qText) return;
    lines.push('', `<b>${idx + 1}. ${escapeHtml(qText)}</b>`);
    const options = Array.isArray(q?.options) ? q.options : [];
    for (const opt of options) {
      lines.push(`  • ${escapeHtml(String(opt))}`);
    }
  });
  lines.push('', '<i>Answer in the Antigravity IDE UI.</i>');
  return truncateText(lines.join('\n'), 4000);
}

export function formatAnswerHtml({ workspaceLabel, answerText }) {
  const header = `💬 <b>Your Answer</b>${formatWorkspaceTag(workspaceLabel)}`;
  const body = truncateText(String(answerText ?? '').trim(), 3400);
  return `${header}\n\n<pre>${escapeHtml(body)}</pre>`;
}

export function formatToolUpdateHtml({ workspaceLabel, toolName, args = {}, error = '' }) {
  const tag = formatWorkspaceTag(workspaceLabel);
  const name = String(toolName || 'tool');
  let detail = '';

  if (args.CommandLine || args.command || args.cmd) {
    detail = truncateText(String(args.CommandLine ?? args.command ?? args.cmd).trim(), 140);
  } else if (args.Path || args.TargetFile || args.AbsolutePath || args.file_path) {
    detail = String(args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.file_path).trim();
  } else if (args.query) {
    detail = truncateText(String(args.query).trim(), 120);
  } else if (args.Role || args.TypeName) {
    detail = [args.TypeName, args.Role].filter(Boolean).join(': ');
  } else if (args.Description) {
    detail = truncateText(String(args.Description).trim(), 120);
  }

  const icon = error ? '⚠️' : '🔧';
  const statusSuffix = error ? ` — <b>Error:</b> <code>${escapeHtml(truncateText(error, 180))}</code>` : '';
  const detailPart = detail ? `: <code>${escapeHtml(detail)}</code>` : '';
  return `${icon} <code>${escapeHtml(name)}</code>${tag}${detailPart}${statusSuffix}`;
}

export function formatStopErrorHtml({ workspaceLabel, terminationReason, error }) {
  const tag = formatWorkspaceTag(workspaceLabel);
  const reason = escapeHtml(terminationReason || 'ERROR');
  const errDetail = error ? `\n<pre>${escapeHtml(truncateText(error, 1800))}</pre>` : '';
  return `🛑 <b>Agent Stopped (${reason})</b>${tag}${errDetail}`;
}

export function buildInlineKeyboard(requestId, grantSuggestion = null) {
  const row1 = [
    { text: '✅ Approve', callback_data: `ag:${requestId}:approve` },
    { text: '❌ Deny', callback_data: `ag:${requestId}:deny` },
  ];

  const row2 = [];
  if (grantSuggestion?.buttonLabel) {
    const label = grantSuggestion.buttonLabel.length > 38
      ? `${grantSuggestion.buttonLabel.slice(0, 35)}…`
      : grantSuggestion.buttonLabel;
    row2.push({ text: label, callback_data: `ag:${requestId}:session` });
  }
  row2.push({ text: '🖥 Ask in IDE', callback_data: `ag:${requestId}:ide` });

  return { inline_keyboard: [row1, row2] };
}

function iconForPermissionKind(kind = '', optionId = '') {
  const k = String(kind || optionId).toLowerCase();
  if (k.includes('allow_always') || k.includes('always')) return '🔓';
  if (k.includes('allow') || k.includes('approve')) return '✅';
  if (k.includes('reject') || k.includes('deny') || k.includes('cancel')) return '❌';
  return '🔘';
}

export function formatAcpPermissionHtml({ workspaceLabel, toolCall = {}, resolution = null }) {
  const toolName = String(toolCall.name || toolCall.kind || 'tool');
  const title = String(toolCall.title || '').trim();
  const args = toolCall.args ?? toolCall.rawInput ?? {};

  const lines = [
    `🛡 <b>Permission Required</b>${formatWorkspaceTag(workspaceLabel)}`,
    `<b>Tool:</b> <code>${escapeHtml(toolName)}</code>`,
  ];

  const summary = String(args.toolSummary ?? args.description ?? '').trim();
  if (summary) {
    lines.push(`<b>Summary:</b> ${escapeHtml(summary)}`);
  }

  const cmd = String(args.CommandLine ?? args.command ?? args.cmd ?? '').trim();
  const filePath = String(
    args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.file_path ?? ''
  ).trim();
  const preview = String(args.Replacement ?? args.Content ?? '').trim();

  if (cmd) {
    lines.push('', `<pre>${escapeHtml(truncateText(cmd, 2200))}</pre>`);
  } else if (filePath) {
    lines.push(`<b>Path:</b> <code>${escapeHtml(filePath)}</code>`);
    if (preview) {
      lines.push('', `<pre>${escapeHtml(truncateText(preview, 1200))}</pre>`);
    }
  } else if (title && title !== toolName) {
    lines.push('', `<pre>${escapeHtml(truncateText(title, 1800))}</pre>`);
  } else if (args && typeof args === 'object' && Object.keys(args).length > 0) {
    lines.push('', `<pre>${escapeHtml(truncateText(JSON.stringify(args, null, 2), 1400))}</pre>`);
  }

  lines.push('');
  if (!resolution) {
    lines.push('<i>Tap a button below, or reply to this message with instructions to deny &amp; guide the agent.</i>');
  } else {
    const timeStr = new Date().toLocaleTimeString('en-GB', { hour12: false });
    if (resolution.cancelled) {
      lines.push(`🚫 <b>Cancelled</b> at ${timeStr}`);
    } else if (resolution.feedback) {
      lines.push(
        `❌ <b>${escapeHtml(resolution.optionName || 'Denied')}</b> at ${timeStr}\n` +
        `<b>Feedback:</b> <i>${escapeHtml(truncateText(resolution.feedback, 300))}</i>`
      );
    } else if (resolution.sessionEditGrant) {
      lines.push(
        `🔓 <b>${escapeHtml(resolution.optionName || 'Allowed all workspace edits (this session)')}</b> at ${timeStr}\n` +
        '<i>Future in-workspace edits in this session will auto-approve. Commands, deletions, sensitive &amp; external files still prompt. Run /mode default to re-lock.</i>'
      );
    } else {
      const icon = iconForPermissionKind(resolution.optionKind, resolution.optionId);
      lines.push(`${icon} <b>${escapeHtml(resolution.optionName || resolution.optionId || 'Resolved')}</b> at ${timeStr}`);
    }
  }

  return lines.join('\n');
}

export function buildAcpPermissionKeyboard(requestId, options = [], { allowSessionEdits = false } = {}) {
  const list = Array.isArray(options) ? options : [];
  if (list.length === 0) return null;

  const buttons = list.map((opt, idx) => {
    const icon = iconForPermissionKind(opt.kind, opt.optionId);
    const rawLabel = `${icon} ${String(opt.name || opt.optionId || `Option ${idx + 1}`)}`;
    const text = rawLabel.length > 36 ? `${rawLabel.slice(0, 33)}…` : rawLabel;
    return {
      text,
      callback_data: `ap:${requestId}:${idx}`,
    };
  });

  // Layout 2 buttons per row when compact, or 1 per row for longer labels
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) {
    const pair = buttons.slice(i, i + 2);
    if (pair.length === 2 && pair[0].text.length <= 22 && pair[1].text.length <= 22) {
      rows.push(pair);
    } else {
      for (const b of pair) rows.push([b]);
    }
  }

  if (allowSessionEdits) {
    rows.push([
      {
        text: '🔓 Allow All Edits (This Session)',
        callback_data: `ap:${requestId}:session_edits`,
      },
    ]);
  }

  return { inline_keyboard: rows };
}

export function formatAcpQuestionHtml({
  workspaceLabel,
  question,
  questionIndex = 0,
  totalQuestions = 1,
  selectedIndices = [],
  resolvedAnswer = null,
}) {
  const qText = String(question?.question ?? '').trim();
  const options = Array.isArray(question?.options) ? question.options : [];
  const isMulti = Boolean(question?.is_multi_select);
  const progress = totalQuestions > 1 ? ` (${questionIndex + 1}/${totalQuestions})` : '';
  const selectedSet = new Set(selectedIndices);

  const lines = [
    `❓ <b>Next Action / Question${progress}</b>${formatWorkspaceTag(workspaceLabel)}`,
    '',
    `<b>${escapeHtml(qText || 'Choose an option:')}</b>`,
  ];

  options.forEach((opt, idx) => {
    const marker = isMulti
      ? (selectedSet.has(idx) ? '☑️' : '⬜')
      : `${idx + 1}.`;
    lines.push(`${marker} ${escapeHtml(String(opt))}`);
  });

  lines.push('');
  if (resolvedAnswer != null) {
    lines.push(`✅ <b>Selected:</b> <code>${escapeHtml(truncateText(String(resolvedAnswer), 300))}</code>`);
  } else if (isMulti) {
    lines.push('<i>Toggle options below, then tap Submit — or reply with custom text.</i>');
  } else {
    lines.push('<i>Tap an option below, or reply with your own custom text.</i>');
  }

  return truncateText(lines.join('\n'), 4000);
}

export function buildAcpQuestionKeyboard(questionId, question, selectedIndices = []) {
  const options = Array.isArray(question?.options) ? question.options : [];
  const isMulti = Boolean(question?.is_multi_select);
  const selectedSet = new Set(selectedIndices);
  const rows = [];

  options.forEach((opt, idx) => {
    const raw = String(opt).trim();
    const prefix = isMulti
      ? (selectedSet.has(idx) ? '☑️ ' : '⬜ ')
      : `${idx + 1}. `;
    const maxLen = 58 - prefix.length;
    const clipped = raw.length > maxLen ? `${raw.slice(0, maxLen - 1)}…` : raw;
    rows.push([
      {
        text: `${prefix}${clipped}`,
        callback_data: `aq:${questionId}:${idx}`,
      },
    ]);
  });

  if (isMulti) {
    rows.push([
      {
        text: `✅ Submit (${selectedSet.size} selected)`,
        callback_data: `aq:${questionId}:submit`,
      },
    ]);
  }

  return { inline_keyboard: rows };
}

export function formatAcpWorkingHtml({
  workspaceLabel,
  currentTool = '',
  counts = {},
  failedCount = 0,
  elapsedSec = 0,
}) {
  const tag = formatWorkspaceTag(workspaceLabel);
  const parts = [];
  if (counts.read) parts.push(`${counts.read} read${counts.read === 1 ? '' : 's'}`);
  if (counts.edit) parts.push(`${counts.edit} edit${counts.edit === 1 ? '' : 's'}`);
  if (counts.execute) parts.push(`${counts.execute} cmd${counts.execute === 1 ? '' : 's'}`);
  if (counts.other) parts.push(`${counts.other} other`);
  if (failedCount) parts.push(`⚠️ ${failedCount} error${failedCount === 1 ? '' : 's'}`);

  const lines = [`⏳ <b>Working…</b>${tag}${elapsedSec >= 5 ? ` <i>(${elapsedSec}s)</i>` : ''}`];
  if (currentTool) {
    lines.push(`🔧 <code>${escapeHtml(truncateText(currentTool, 140))}</code>`);
  }
  if (parts.length > 0) {
    lines.push(`📊 ${escapeHtml(parts.join(' · '))}`);
  }
  return lines.join('\n');
}

export function createTelegramClient(botToken, { fetchImpl = globalThis.fetch, apiBase = 'https://api.telegram.org' } = {}) {
  if (!botToken) {
    throw new Error('TELEGRAM_BOT_TOKEN is missing');
  }

  async function callApi(method, body = {}, timeoutMs = 10_000, attempt = 0) {
    const url = `${apiBase}/bot${botToken}/${method}`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    let payload;
    try {
      payload = await res.json();
    } catch {
      throw new Error(`Telegram ${method} returned non-JSON response (HTTP ${res.status})`);
    }

    if ((res.status === 429 || payload?.error_code === 429) && attempt < 2) {
      const retryAfterSec = Math.min(Number(payload?.parameters?.retry_after ?? 1), 5);
      await sleep(Math.max(0.2, retryAfterSec) * 1000);
      return callApi(method, body, timeoutMs, attempt + 1);
    }

    if (!res.ok || !payload?.ok) {
      const err = new Error(payload?.description || `Telegram ${method} failed (HTTP ${res.status})`);
      err.statusCode = res.status;
      err.errorCode = payload?.error_code;
      throw err;
    }

    return payload.result;
  }

  return {
    getMe() {
      return callApi('getMe', {}, 8_000);
    },

    getChat({ chatId }) {
      return callApi('getChat', { chat_id: chatId }, 8_000);
    },

    createForumTopic({ chatId, name, iconColor }) {
      return callApi('createForumTopic', {
        chat_id: chatId,
        name: String(name ?? 'Project').slice(0, 128),
        ...(iconColor != null ? { icon_color: iconColor } : {}),
      }, 10_000);
    },

    async sendMessage({ chatId, messageThreadId = null, html, replyMarkup, disableNotification = false }) {
      const threadField = messageThreadId != null ? { message_thread_id: Number(messageThreadId) } : {};
      const baseBody = {
        chat_id: chatId,
        ...threadField,
        text: html,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(disableNotification ? { disable_notification: true } : {}),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      };

      try {
        return await callApi('sendMessage', baseBody, 10_000);
      } catch (err) {
        if (err?.statusCode === 400 && /can't parse entities/i.test(err.message)) {
          return callApi('sendMessage', {
            chat_id: chatId,
            ...threadField,
            text: truncateText(stripHtmlTags(html), 4090),
            disable_web_page_preview: true,
            ...(disableNotification ? { disable_notification: true } : {}),
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          }, 10_000);
        }
        throw err;
      }
    },

    async editMessageText({ chatId, messageId, html, replyMarkup }) {
      const body = {
        chat_id: chatId,
        message_id: messageId,
        text: html,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
      };
      try {
        return await callApi('editMessageText', body, 8_000);
      } catch (err) {
        if (err?.statusCode === 400 && /message is not modified/i.test(err.message)) {
          return { message_id: messageId };
        }
        if (err?.statusCode === 400 && /can't parse entities/i.test(err.message)) {
          return callApi('editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text: truncateText(stripHtmlTags(html), 4090),
            disable_web_page_preview: true,
            ...(replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
          }, 8_000);
        }
        throw err;
      }
    },

    deleteMessage({ chatId, messageId }) {
      return callApi('deleteMessage', {
        chat_id: chatId,
        message_id: messageId,
      }, 6_000);
    },

    sendChatAction({ chatId, messageThreadId = null, action = 'typing' }) {
      const threadField = messageThreadId != null ? { message_thread_id: Number(messageThreadId) } : {};
      return callApi('sendChatAction', {
        chat_id: chatId,
        ...threadField,
        action,
      }, 6_000);
    },

    setMyCommands({ commands }) {
      return callApi('setMyCommands', { commands }, 8_000);
    },

    getFile({ fileId }) {
      return callApi('getFile', { file_id: fileId }, 10_000);
    },

    async downloadFileBuffer({ filePath }) {
      const url = `${apiBase}/file/bot${botToken}/${filePath}`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) {
        throw new Error(`Telegram file download failed (HTTP ${res.status})`);
      }
      return Buffer.from(await res.arrayBuffer());
    },

    answerCallbackQuery({ callbackQueryId, text, showAlert = false }) {
      return callApi('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        text,
        show_alert: showAlert,
      }, 6_000);
    },

    getUpdates({
      offset,
      timeoutSeconds = 4,
      allowedUpdates = ['callback_query', 'message', 'my_chat_member'],
    }) {
      return callApi('getUpdates', {
        ...(offset != null ? { offset } : {}),
        timeout: timeoutSeconds,
        allowed_updates: allowedUpdates,
      }, (timeoutSeconds + 8) * 1000);
    },
  };
}
