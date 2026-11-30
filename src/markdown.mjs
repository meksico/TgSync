export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Splits Markdown text into chunks <= maxChunkChars while keeping fenced code
 * blocks balanced across chunk boundaries.
 */
export function splitMarkdownChunks(markdown, maxChunkChars = 3000) {
  const text = String(markdown ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return [];
  if (text.length <= maxChunkChars) return [text];

  const lines = text.split('\n');
  const chunks = [];
  let currentLines = [];
  let currentLen = 0;
  let openFence = null; // e.g., "```js"

  const fenceOverhead = () => (openFence ? 4 : 0); // "\n```"

  function flushChunk() {
    if (currentLines.length === 0) return;
    let body = currentLines.join('\n');
    if (openFence) {
      body += '\n```';
    }
    if (body.trim()) {
      chunks.push(body);
    }
    currentLines = [];
    currentLen = 0;
    if (openFence) {
      currentLines.push(openFence);
      currentLen = openFence.length;
    }
  }

  for (const line of lines) {
    const trimmedLine = line.trim();
    const fenceMatch = trimmedLine.match(/^```(.*)$/);

    // If a single line itself exceeds maxChunkChars, split it into pieces
    const maxLineCapacity = Math.max(200, maxChunkChars - fenceOverhead() - (openFence ? openFence.length + 1 : 0));
    if (line.length > maxLineCapacity) {
      if (currentLines.length > (openFence ? 1 : 0)) {
        flushChunk();
      }
      let offset = 0;
      while (offset < line.length) {
        const slice = line.slice(offset, offset + maxLineCapacity);
        currentLines.push(slice);
        currentLen += (currentLines.length > 1 ? 1 : 0) + slice.length;
        offset += maxLineCapacity;
        if (offset < line.length) {
          flushChunk();
        }
      }
      continue;
    }

    const addedLen = (currentLines.length > 0 ? 1 : 0) + line.length;
    if (currentLen + addedLen + fenceOverhead() > maxChunkChars && currentLines.length > (openFence ? 1 : 0)) {
      flushChunk();
    }

    currentLines.push(line);
    currentLen += (currentLines.length > 1 ? 1 : 0) + line.length;

    if (fenceMatch) {
      if (!openFence) {
        openFence = trimmedLine;
      } else if (trimmedLine === '```') {
        openFence = null;
      }
    }
  }

  if (currentLines.length > 0) {
    let body = currentLines.join('\n');
    if (openFence && body.trim() !== openFence) {
      body += '\n```';
    }
    if (body.trim() && body.trim() !== openFence) {
      chunks.push(body);
    }
  }

  return chunks;
}

/**
 * Converts common Markdown syntax to Telegram-safe HTML.
 */
export function markdownToTelegramHtml(markdown) {
  const input = String(markdown ?? '').replace(/\r\n/g, '\n');
  if (!input.trim()) return '';

  const codeBlocks = [];
  const inlineCodes = [];

  // 1. Extract fenced code blocks before escaping HTML
  let text = input.replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g, (_match, lang, code) => {
    const idx = codeBlocks.length;
    const cleanCode = code.replace(/\n$/, '');
    const safeCode = escapeHtml(cleanCode);
    const html = lang
      ? `<pre><code class="language-${escapeHtml(lang)}">${safeCode}</code></pre>`
      : `<pre>${safeCode}</pre>`;
    codeBlocks.push(html);
    return `\u0000TGSYNC_CB_${idx}\u0000`;
  });

  // 2. Extract inline code spans
  text = text.replace(/`([^`\n]+)`/g, (_match, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000TGSYNC_IC_${idx}\u0000`;
  });

  // 3. Extract markdown links so URLs & labels can be safely escaped
  const links = [];
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label, url) => {
    const idx = links.length;
    const safeLabel = escapeHtml(label);
    if (/^(?:https?|tg):\/\//i.test(url)) {
      links.push(`<a href="${escapeHtml(url)}">${safeLabel}</a>`);
    } else {
      // Telegram rejects file:// and relative links in <a href>
      links.push(`<code>${safeLabel}</code>`);
    }
    return `\u0000TGSYNC_LK_${idx}\u0000`;
  });

  // 4. Escape remaining HTML characters
  text = escapeHtml(text);

  // 5. Headings (# Title -> <b>Title</b>)
  text = text.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');

  // 6. Bold (**text** or __text__)
  text = text.replace(/\*\*([^\n*]+(?:\*(?!\*)[^\n*]*)*)\*\*/g, '<b>$1</b>');
  text = text.replace(/__([^\n_]+(?:_(?!_)[^\n_]*)*)__/g, '<b>$1</b>');

  // 7. Strikethrough (~~text~~)
  text = text.replace(/~~([^\n~]+)~~/g, '<s>$1</s>');

  // 8. Italic (*text* — avoiding list bullets at start of line)
  text = text.replace(/(?<!\*)\*(?!\s|\*)([^\n*]+?)(?<!\s)\*(?!\*)/g, '<i>$1</i>');

  // 9. Restore placeholders
  text = text.replace(/\u0000TGSYNC_LK_(\d+)\u0000/g, (_m, i) => links[Number(i)] ?? '');
  text = text.replace(/\u0000TGSYNC_IC_(\d+)\u0000/g, (_m, i) => inlineCodes[Number(i)] ?? '');
  text = text.replace(/\u0000TGSYNC_CB_(\d+)\u0000/g, (_m, i) => codeBlocks[Number(i)] ?? '');

  return text;
}

/**
 * Formats a header + Markdown body into one or more Telegram HTML messages
 * guaranteed to fit within Telegram's 4096-character limit.
 */
export function formatRichTelegramChunks(headerHtml, markdownBody, maxChunkChars = 3000) {
  let effectiveLimit = maxChunkChars;
  let mdChunks = splitMarkdownChunks(markdownBody, effectiveLimit);
  if (mdChunks.length === 0) return [];

  // Re-split smaller if HTML entity escaping expanded any chunk near 4096 chars
  let built = buildHtmlMessages(headerHtml, mdChunks);
  while (built.some((msg) => msg.length > 4000) && effectiveLimit > 800) {
    effectiveLimit = Math.floor(effectiveLimit * 0.65);
    mdChunks = splitMarkdownChunks(markdownBody, effectiveLimit);
    built = buildHtmlMessages(headerHtml, mdChunks);
  }

  return built.map((msg) => (msg.length <= 4096 ? msg : `${msg.slice(0, 4080)}\n…`));
}

function buildHtmlMessages(headerHtml, mdChunks) {
  const total = mdChunks.length;
  return mdChunks.map((chunk, idx) => {
    const prefix = total > 1 && idx > 0
      ? `${headerHtml} <i>(${idx + 1}/${total})</i>`
      : headerHtml;
    return `${prefix}\n\n${markdownToTelegramHtml(chunk)}`;
  });
}
