import test from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeHtml,
  formatRichTelegramChunks,
  markdownToTelegramHtml,
  splitMarkdownChunks,
} from '../src/markdown.mjs';

test('escapeHtml escapes &, <, >, and quotes safely', () => {
  assert.equal(escapeHtml('<script attr="x">&'), '&lt;script attr=&quot;x&quot;&gt;&amp;');
});

test('markdownToTelegramHtml converts headings, bold, italic, code, and links safely', () => {
  const md = [
    '# Heading One',
    '',
    'Hello **bold** and *italic* and ~~old~~ with `inline <tag>` code.',
    'External: [Docs](https://example.com/a?x=1&y=2)',
    'Local: [hooks.mjs](file:///Users/test/hook.mjs#L10)',
    '',
    '```js',
    'const x = a < b && c > d;',
    '```',
  ].join('\n');

  const html = markdownToTelegramHtml(md);

  assert.ok(html.includes('<b>Heading One</b>'));
  assert.ok(html.includes('<b>bold</b>'));
  assert.ok(html.includes('<i>italic</i>'));
  assert.ok(html.includes('<s>old</s>'));
  assert.ok(html.includes('<code>inline &lt;tag&gt;</code>'));
  assert.ok(html.includes('<a href="https://example.com/a?x=1&amp;y=2">Docs</a>'));
  assert.ok(html.includes('<code>hooks.mjs</code>'));
  assert.ok(!html.includes('file://'));
  assert.ok(html.includes('<pre><code class="language-js">const x = a &lt; b &amp;&amp; c &gt; d;</code></pre>'));
});

test('splitMarkdownChunks preserves fenced code blocks across chunk boundaries', () => {
  const codeLines = Array.from({ length: 120 }, (_, i) => `console.log("line_${i}_padding_text_here");`);
  const md = `Intro paragraph.\n\n\`\`\`js\n${codeLines.join('\n')}\n\`\`\`\n\nOutro.`;

  const chunks = splitMarkdownChunks(md, 900);
  assert.ok(chunks.length >= 3);

  for (const chunk of chunks) {
    assert.ok(chunk.length <= 900, `Chunk exceeded limit: ${chunk.length}`);
    const fences = chunk.match(/```/g) || [];
    assert.equal(fences.length % 2, 0, `Unbalanced code fence in chunk:\n${chunk}`);
  }
});

test('formatRichTelegramChunks guarantees every HTML chunk fits within Telegram 4096-char limit', () => {
  const longSpecialChars = Array.from({ length: 220 }, () => 'a < b && c > d **ok**').join('\n');
  const chunks = formatRichTelegramChunks('🤖 <b>Antigravity</b>', longSpecialChars, 3000);

  assert.ok(chunks.length >= 2);
  assert.ok(chunks[0].startsWith('🤖 <b>Antigravity</b>\n\n'));
  assert.ok(chunks[1].startsWith('🤖 <b>Antigravity</b> <i>(2/'));

  for (const msg of chunks) {
    assert.ok(msg.length <= 4096, `HTML message exceeded 4096 chars: ${msg.length}`);
  }
});
