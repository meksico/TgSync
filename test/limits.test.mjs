import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildLimitsKeyboard,
  computeRemainingResetSeconds,
  createLimitsProvider,
  formatLimitsCliText,
  formatLimitsCompactSummary,
  formatLimitsTelegramHtml,
  formatResetCountdown,
  normalizeQuotaPayload,
  probeAntigravityLimits,
  quotaStatusEmoji,
  renderProgressBar,
} from '../src/limits.mjs';

const SAMPLE_PAYLOAD = {
  version: '1.5.20',
  email: 'dev@example.com',
  product: 'antigravity',
  model: {
    id: 'Gemini 4 Neon (High)',
    display_name: 'Gemini 4 Neon (High)',
    effort: 'high',
  },
  quota: {
    '3p-5h': {
      remaining_fraction: 1,
      reset_time: '1970-01-01T00:00:00Z',
      reset_in_seconds: 0,
    },
    '3p-weekly': {
      remaining_fraction: 0.42,
      reset_time: '2026-12-06T00:00:00Z',
      reset_in_seconds: 320000,
    },
    'gemini-5h': {
      remaining_fraction: 0.9545,
      reset_time: '2026-12-02T11:27:26Z',
      reset_in_seconds: 16476,
    },
    'gemini-weekly': {
      remaining_fraction: 0.7679,
      reset_time: '2026-12-08T08:37:31Z',
      reset_in_seconds: 524681,
    },
  },
};

test('normalizeQuotaPayload groups Gemini & Claude/GPT buckets, handles epoch-0 full & extra buckets', () => {
  const fetchedAt = '2026-12-02T06:52:50.000Z';
  const payloadWithExtra = {
    ...SAMPLE_PAYLOAD,
    quota: {
      ...SAMPLE_PAYLOAD.quota,
      'custom-burst': {
        remaining_fraction: 0.12,
        reset_time: '2026-12-02T07:52:50Z',
        reset_in_seconds: 3600,
      },
    },
  };

  const snap = normalizeQuotaPayload(payloadWithExtra, { fetchedAt });
  assert.equal(snap.email, 'dev@example.com');
  assert.equal(snap.version, '1.5.20');
  assert.equal(snap.groups.length, 3);
  assert.equal(snap.groups[0].title, 'Gemini Models');
  assert.deepEqual(
    snap.groups[0].buckets.map((b) => b.key),
    ['gemini-weekly', 'gemini-5h']
  );
  assert.equal(snap.groups[1].title, 'Claude and GPT models');
  assert.deepEqual(
    snap.groups[1].buckets.map((b) => b.key),
    ['3p-weekly', '3p-5h']
  );
  assert.equal(snap.groups[2].title, 'Other Models');
  assert.equal(snap.groups[2].buckets[0].key, 'custom-burst');

  // Epoch-0 full bucket has resetTime=null and isFullUnused=true
  assert.equal(snap.buckets['3p-5h'].resetTime, null);
  assert.equal(snap.buckets['3p-5h'].isFullUnused, true);
  assert.equal(snap.buckets['gemini-weekly'].remainingPercent, 77);
  assert.equal(snap.buckets['gemini-5h'].remainingPercent, 95);
});

test('formatting helpers render accurate bars, countdowns, Telegram HTML, compact summary & CLI text', () => {
  const fetchedAt = '2026-12-02T06:52:50.000Z';
  const nowMs = Date.parse(fetchedAt);
  const snap = normalizeQuotaPayload(SAMPLE_PAYLOAD, { fetchedAt });

  assert.equal(renderProgressBar(1, 10), '██████████');
  assert.equal(renderProgressBar(0.5, 10), '█████░░░░░');
  assert.equal(renderProgressBar(0, 10), '░░░░░░░░░░');

  assert.equal(quotaStatusEmoji(80), '🟢');
  assert.equal(quotaStatusEmoji(35), '🟡');
  assert.equal(quotaStatusEmoji(10), '🟠');
  assert.equal(quotaStatusEmoji(0), '🔴');

  assert.equal(formatResetCountdown(0), 'now');
  assert.equal(formatResetCountdown(45), '45s');
  assert.equal(formatResetCountdown(2400), '40m');
  assert.equal(formatResetCountdown(16476), '4h 34m');
  assert.equal(formatResetCountdown(524681), '6d 1h');

  // Countdown advances live against resetTime
  const laterSec = computeRemainingResetSeconds(snap.buckets['gemini-5h'], {
    fetchedAtMs: nowMs,
    nowMs: nowMs + 60_000,
  });
  assert.equal(laterSec, 16416);

  const compact = formatLimitsCompactSummary(snap);
  assert.equal(compact, 'Gemini 95% 5h / 77% wk · Claude/GPT 100% 5h / 42% wk');

  const html = formatLimitsTelegramHtml(snap, { nowMs });
  assert.ok(html.includes('<b>Gemini Models</b>'));
  assert.ok(html.includes('<b>Claude and GPT models</b>'));
  assert.ok(html.includes('<b>77%</b> · Weekly <i>(resets in 6d 1h)</i>'));
  assert.ok(html.includes('<b>95%</b> · 5-Hour <i>(resets in 4h 34m)</i>'));
  assert.ok(html.includes('<b>100%</b> · 5-Hour <i>(full)</i>'));
  assert.ok(html.includes('Zero LLM tokens spent'));

  const kb = buildLimitsKeyboard();
  assert.equal(kb.inline_keyboard[0][0].callback_data, 'ac:limits:refresh');

  const cli = formatLimitsCliText(snap, { appVersion: '2.1.0', nowMs });
  assert.ok(cli.includes('TgSync v2.1.0'));
  assert.ok(cli.includes('Gemini Models:'));
  assert.ok(cli.includes('Claude and GPT models:'));
  assert.ok(cli.includes('(full)'));
});

test('createLimitsProvider deduplicates concurrent probes, caches within TTL, and bypasses cache on forceRefresh', async () => {
  let calls = 0;
  let clock = 1_000_000;

  const provider = createLimitsProvider({
    cacheTtlMs: 30_000,
    nowFn: () => clock,
    probeFn: async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return normalizeQuotaPayload(SAMPLE_PAYLOAD, {
        fetchedAt: new Date(clock).toISOString(),
      });
    },
  });

  // Concurrent calls share one single-flight probe
  const [a, b] = await Promise.all([provider.getLimits(), provider.getLimits()]);
  assert.equal(calls, 1);
  assert.equal(a.fromCache, false);
  assert.equal(b.fromCache, false);

  // Within TTL -> returns cached without probing
  clock += 10_000;
  const cached = await provider.getLimits();
  assert.equal(calls, 1);
  assert.equal(cached.fromCache, true);

  // forceRefresh bypasses cache
  const forced = await provider.getLimits({ forceRefresh: true });
  assert.equal(calls, 2);
  assert.equal(forced.fromCache, false);

  // After TTL expires -> re-probes
  clock += 31_000;
  const expired = await provider.getLimits();
  assert.equal(calls, 3);
  assert.equal(expired.fromCache, false);
});

test('probeAntigravityLimits executes ephemeral --settings statusLine command inside PTY using fake agy binary', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-fake-agy-'));
  try {
    const fakeAgy = path.join(tmpDir, 'fake-agy');
    const scriptBody = `#!/usr/bin/env node
import { execSync } from 'node:child_process';
const idx = process.argv.indexOf('--settings');
if (idx === -1 || !process.argv[idx + 1]) process.exit(2);
const settings = JSON.parse(process.argv[idx + 1]);
const cmd = settings?.statusLine?.command;
if (!cmd) process.exit(3);
const payload = ${JSON.stringify(SAMPLE_PAYLOAD)};
execSync(cmd, { input: JSON.stringify(payload), stdio: ['pipe', 'ignore', 'ignore'] });
setTimeout(() => process.exit(0), 5000);
`;
    fs.writeFileSync(fakeAgy, scriptBody, { mode: 0o755 });

    const snap = await probeAntigravityLimits({
      agyBin: fakeAgy,
      cwd: tmpDir,
      timeoutMs: 8000,
    });
    assert.equal(snap.email, 'dev@example.com');
    assert.equal(snap.buckets['gemini-5h'].remainingPercent, 95);
    assert.equal(snap.buckets['gemini-weekly'].remainingPercent, 77);
    assert.equal(snap.buckets['3p-5h'].isFullUnused, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
