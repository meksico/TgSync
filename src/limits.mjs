import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveExecutable } from './service.mjs';
import { escapeHtml } from './telegram.mjs';

export const DEFAULT_LIMITS_CACHE_TTL_MS = 30_000;
export const DEFAULT_LIMITS_TIMEOUT_MS = 15_000;

const KNOWN_GROUPS = [
  {
    id: 'gemini',
    title: 'Gemini Models',
    shortTitle: 'Gemini',
    keys: ['gemini-weekly', 'gemini-5h'],
  },
  {
    id: '3p',
    title: 'Claude and GPT models',
    shortTitle: 'Claude/GPT',
    keys: ['3p-weekly', '3p-5h'],
  },
];

const BUCKET_META = {
  'gemini-weekly': { groupId: 'gemini', label: 'Weekly', shortLabel: 'wk' },
  'gemini-5h': { groupId: 'gemini', label: '5-Hour', shortLabel: '5h' },
  '3p-weekly': { groupId: '3p', label: 'Weekly', shortLabel: 'wk' },
  '3p-5h': { groupId: '3p', label: '5-Hour', shortLabel: '5h' },
};

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\r/g, '');
}

function clampFraction(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.min(1, Math.max(0, num));
}

function parseValidResetTime(iso) {
  const str = String(iso ?? '').trim();
  if (!str) return null;
  const ms = Date.parse(str);
  if (!Number.isFinite(ms)) return null;
  // Treat Unix epoch 0 (1970-01-01T00:00:00Z) as "no active reset window"
  if (ms <= 86_400_000) return null;
  return new Date(ms).toISOString();
}

function inferBucketMeta(key) {
  const normalizedKey = String(key ?? '').trim();
  if (BUCKET_META[normalizedKey]) return BUCKET_META[normalizedKey];

  const lower = normalizedKey.toLowerCase();
  const groupId = lower.startsWith('gemini')
    ? 'gemini'
    : (lower.startsWith('3p') || lower.includes('claude') || lower.includes('gpt'))
      ? '3p'
      : 'other';

  if (lower.includes('weekly') || lower.endsWith('-wk')) {
    return { groupId, label: 'Weekly', shortLabel: 'wk' };
  }
  if (lower.includes('5h')) {
    return { groupId, label: '5-Hour', shortLabel: '5h' };
  }
  return { groupId, label: normalizedKey, shortLabel: normalizedKey };
}

export function normalizeQuotaPayload(rawPayload, { fetchedAt = new Date().toISOString() } = {}) {
  const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  const rawQuota = payload.quota && typeof payload.quota === 'object' ? payload.quota : {};
  const fetchedAtMs = Date.parse(fetchedAt) || Date.now();
  const fetchedAtIso = new Date(fetchedAtMs).toISOString();

  const bucketsByKey = {};
  for (const [key, entry] of Object.entries(rawQuota)) {
    if (!entry || typeof entry !== 'object') continue;
    const meta = inferBucketMeta(key);
    const remainingFraction = clampFraction(entry.remaining_fraction ?? entry.remainingFraction);
    const remainingPercent = Math.round(remainingFraction * 100);
    const usedPercent = 100 - remainingPercent;
    const resetTime = parseValidResetTime(entry.reset_time ?? entry.resetTime);
    const rawResetSec = Number(entry.reset_in_seconds ?? entry.resetInSeconds ?? 0);
    const resetInSeconds = Number.isFinite(rawResetSec) && rawResetSec > 0 ? Math.round(rawResetSec) : 0;
    const isFullUnused = remainingFraction >= 0.9999 && resetInSeconds === 0 && !resetTime;

    bucketsByKey[key] = {
      key,
      groupId: meta.groupId,
      label: meta.label,
      shortLabel: meta.shortLabel,
      remainingFraction,
      remainingPercent,
      usedPercent,
      resetTime,
      resetInSeconds,
      isFullUnused,
    };
  }

  const groups = [];
  const placedKeys = new Set();

  for (const def of KNOWN_GROUPS) {
    const items = [];
    for (const k of def.keys) {
      if (bucketsByKey[k]) {
        items.push(bucketsByKey[k]);
        placedKeys.add(k);
      }
    }
    for (const [k, b] of Object.entries(bucketsByKey)) {
      if (!placedKeys.has(k) && b.groupId === def.id) {
        items.push(b);
        placedKeys.add(k);
      }
    }
    if (items.length > 0) {
      groups.push({ id: def.id, title: def.title, shortTitle: def.shortTitle, buckets: items });
    }
  }

  const otherItems = Object.entries(bucketsByKey)
    .filter(([k]) => !placedKeys.has(k))
    .map(([, b]) => b);
  if (otherItems.length > 0) {
    groups.push({ id: 'other', title: 'Other Models', shortTitle: 'Other', buckets: otherItems });
  }

  const modelObj = payload.model && typeof payload.model === 'object' ? payload.model : {};

  return {
    fetchedAt: fetchedAtIso,
    fetchedAtMs,
    fromCache: false,
    version: String(payload.version ?? '').trim(),
    email: String(payload.email ?? '').trim(),
    product: String(payload.product ?? 'antigravity').trim(),
    model: {
      id: String(modelObj.id ?? '').trim(),
      displayName: String(modelObj.display_name ?? modelObj.displayName ?? modelObj.id ?? '').trim(),
      effort: String(modelObj.effort ?? '').trim(),
    },
    buckets: bucketsByKey,
    groups,
  };
}

export function computeRemainingResetSeconds(bucket, { fetchedAtMs = Date.now(), nowMs = Date.now() } = {}) {
  if (!bucket) return 0;
  if (bucket.resetTime) {
    const targetMs = Date.parse(bucket.resetTime);
    if (Number.isFinite(targetMs)) {
      return Math.max(0, Math.floor((targetMs - nowMs) / 1000));
    }
  }
  if (bucket.resetInSeconds > 0) {
    const elapsedSec = Math.max(0, Math.floor((nowMs - fetchedAtMs) / 1000));
    return Math.max(0, bucket.resetInSeconds - elapsedSec);
  }
  return 0;
}

export function formatResetCountdown(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  if (total <= 0) return 'now';
  if (total < 60) return `${total}s`;
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return `${mins}m`;
}

export function renderProgressBar(fraction, width = 10) {
  const clamped = clampFraction(fraction);
  const filled = Math.min(width, Math.max(0, Math.round(clamped * width)));
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

export function quotaStatusEmoji(remainingPercent) {
  if (remainingPercent >= 50) return '🟢';
  if (remainingPercent >= 20) return '🟡';
  if (remainingPercent > 0) return '🟠';
  return '🔴';
}

function formatBucketResetNote(bucket, { fetchedAtMs, nowMs, includeIso = false } = {}) {
  if (bucket.isFullUnused) return 'full';
  const sec = computeRemainingResetSeconds(bucket, { fetchedAtMs, nowMs });
  if (sec <= 0) {
    return bucket.remainingFraction >= 0.9999 ? 'full' : 'resetting soon';
  }
  const countdown = formatResetCountdown(sec);
  if (includeIso && bucket.resetTime) {
    return `resets in ${countdown} · ${bucket.resetTime}`;
  }
  return `resets in ${countdown}`;
}

export function buildLimitsKeyboard() {
  return {
    inline_keyboard: [[{ text: '🔄 Refresh', callback_data: 'ac:limits:refresh' }]],
  };
}

export function formatLimitsTelegramHtml(snapshot, { nowMs = Date.now() } = {}) {
  const snap = snapshot ?? {};
  const groups = Array.isArray(snap.groups) ? snap.groups : [];
  const fetchedAtMs = snap.fetchedAtMs || Date.parse(snap.fetchedAt) || nowMs;

  const lines = ['🔋 <b>Antigravity Quotas &amp; Limits</b>'];

  const metaParts = [];
  if (snap.email) metaParts.push(`<code>${escapeHtml(snap.email)}</code>`);
  if (snap.version) metaParts.push(`<code>agy ${escapeHtml(snap.version)}</code>`);
  if (metaParts.length > 0) {
    lines.push(metaParts.join(' · '));
  }

  if (groups.length === 0) {
    lines.push('', '<i>No quota buckets reported by Antigravity CLI.</i>');
  } else {
    for (const group of groups) {
      lines.push('', `<b>${escapeHtml(group.title)}</b>`);
      for (const b of group.buckets) {
        const icon = quotaStatusEmoji(b.remainingPercent);
        const bar = renderProgressBar(b.remainingFraction, 10);
        const note = formatBucketResetNote(b, { fetchedAtMs, nowMs });
        lines.push(
          `${icon} <code>${bar}</code> <b>${b.remainingPercent}%</b> · ${escapeHtml(b.label)} <i>(${escapeHtml(note)})</i>`
        );
      }
    }
  }

  const timeUtc = new Date(fetchedAtMs).toISOString().slice(11, 19);
  const ageSec = Math.max(0, Math.floor((nowMs - fetchedAtMs) / 1000));
  const cacheNote = snap.fromCache && ageSec > 0 ? ` (cached ${ageSec}s ago)` : '';
  lines.push('', `<i>Updated: ${timeUtc} UTC${escapeHtml(cacheNote)} · Zero LLM tokens spent</i>`);

  return lines.join('\n');
}

export function formatLimitsCompactSummary(snapshot) {
  const groups = Array.isArray(snapshot?.groups) ? snapshot.groups : [];
  if (groups.length === 0) return 'n/a';

  const groupSummaries = [];
  for (const group of groups) {
    // Prefer 5h before weekly in compact inline summary for quick scanning
    const sorted = [...group.buckets].sort((a, b) => {
      if (a.shortLabel === '5h' && b.shortLabel !== '5h') return -1;
      if (b.shortLabel === '5h' && a.shortLabel !== '5h') return 1;
      return 0;
    });
    const parts = sorted.map((b) => `${b.remainingPercent}% ${b.shortLabel}`);
    groupSummaries.push(`${group.shortTitle} ${parts.join(' / ')}`);
  }

  return groupSummaries.join(' · ');
}

export function formatLimitsCliText(snapshot, { appVersion = '', nowMs = Date.now() } = {}) {
  const snap = snapshot ?? {};
  const groups = Array.isArray(snap.groups) ? snap.groups : [];
  const fetchedAtMs = snap.fetchedAtMs || Date.parse(snap.fetchedAt) || nowMs;

  const header = appVersion
    ? `=== Antigravity Quotas & Limits (TgSync v${appVersion}) ===`
    : '=== Antigravity Quotas & Limits ===';

  const lines = [header, ''];
  if (snap.email) lines.push(`Account   : ${snap.email}`);
  if (snap.version) lines.push(`CLI       : agy ${snap.version}`);
  if (snap.model?.displayName) lines.push(`Model     : ${snap.model.displayName}`);
  lines.push(`Updated   : ${new Date(fetchedAtMs).toISOString()} (zero LLM tokens)`);

  if (groups.length === 0) {
    lines.push('', 'No quota buckets reported by Antigravity CLI.');
  } else {
    for (const group of groups) {
      lines.push('', `${group.title}:`);
      for (const b of group.buckets) {
        const labelPad = b.label.padEnd(8, ' ');
        const bar = renderProgressBar(b.remainingFraction, 10);
        const pctPad = String(b.remainingPercent).padStart(3, ' ');
        const note = formatBucketResetNote(b, { fetchedAtMs, nowMs, includeIso: true });
        lines.push(`  ${labelPad} [${bar}] ${pctPad}% remaining  (${note})`);
      }
    }
  }

  return lines.join('\n');
}

function buildCaptureHelperSource() {
  return [
    "import fs from 'node:fs';",
    'const outFile = process.argv[2];',
    "let raw = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { raw += chunk; });",
    "process.stdin.on('end', () => {",
    '  try {',
    '    const parsed = JSON.parse(raw);',
    "    if (parsed && typeof parsed === 'object') {",
    "      const hasQuota = Boolean(parsed.quota && typeof parsed.quota === 'object' && Object.keys(parsed.quota).length > 0);",
    '      if (hasQuota || !fs.existsSync(outFile)) {',
    '        const tmp = `${outFile}.${process.pid}.tmp`;',
    '        fs.writeFileSync(tmp, JSON.stringify(parsed), { mode: 0o600 });',
    '        fs.renameSync(tmp, outFile);',
    '      }',
    '    }',
    '  } catch {',
    '    // Ignore non-JSON stdin',
    '  }',
    '});',
    '',
  ].join('\n');
}

function buildPythonPtyRunnerSource() {
  return `
import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time

agy_bin = sys.argv[1]
settings_json = sys.argv[2]
out_file = sys.argv[3]
cwd = sys.argv[4]
timeout_sec = float(sys.argv[5])

master, slave = pty.openpty()
try:
    winsize = struct.pack("HHHH", 40, 120, 0, 0)
    fcntl.ioctl(slave, termios.TIOCSWINSZ, winsize)
except Exception:
    pass

proc = subprocess.Popen(
    [agy_bin, "--settings", settings_json],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    cwd=cwd,
    start_new_session=True,
    close_fds=True,
)
os.close(slave)

def has_quota(path):
    if not os.path.exists(path) or os.path.getsize(path) == 0:
        return False
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        q = data.get("quota")
        return isinstance(q, dict) and len(q) > 0
    except Exception:
        return False

def terminate_group(p):
    if p.poll() is not None:
        return
    try:
        os.killpg(p.pid, signal.SIGTERM)
    except Exception:
        try:
            p.terminate()
        except Exception:
            pass
    try:
        p.wait(timeout=1.5)
    except Exception:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except Exception:
            try:
                p.kill()
            except Exception:
                pass
        try:
            p.wait(timeout=1.0)
        except Exception:
            pass

deadline = time.monotonic() + timeout_sec
pty_tail = bytearray()
captured = False

try:
    while time.monotonic() < deadline:
        if has_quota(out_file):
            captured = True
            break
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try:
                chunk = os.read(master, 4096)
                if not chunk:
                    break
                pty_tail.extend(chunk)
                if len(pty_tail) > 8192:
                    del pty_tail[:-4096]
            except OSError:
                break
        if proc.poll() is not None:
            if has_quota(out_file):
                captured = True
            break
finally:
    terminate_group(proc)
    try:
        os.close(master)
    except Exception:
        pass

if not captured and has_quota(out_file):
    captured = True

if captured:
    sys.exit(0)

if pty_tail:
    sys.stderr.write(pty_tail.decode("utf-8", errors="replace")[-1500:])
sys.exit(1 if proc.returncode in (None, 0) else proc.returncode)
`.trim();
}

function readCapturedJson(outFile) {
  try {
    if (!fs.existsSync(outFile)) return null;
    const raw = fs.readFileSync(outFile, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function runWithPythonPty({ pythonBin, agyPath, settingsJson, outFile, cwd, timeoutMs, env }) {
  return new Promise((resolve, reject) => {
    const pyScript = buildPythonPtyRunnerSource();
    const timeoutSec = Math.max(2, timeoutMs / 1000);
    const child = spawn(
      pythonBin,
      ['-c', pyScript, agyPath, settingsJson, outFile, cwd, String(timeoutSec)],
      {
        cwd,
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      }
    );

    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 4096) stderr = stderr.slice(-4096);
    });

    const hardTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }, timeoutMs + 3000);
    hardTimer.unref?.();

    child.on('error', (err) => {
      clearTimeout(hardTimer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(hardTimer);
      const parsed = readCapturedJson(outFile);
      const hasQuota = Boolean(
        parsed?.quota && typeof parsed.quota === 'object' && Object.keys(parsed.quota).length > 0
      );
      if (hasQuota) {
        resolve(parsed);
        return;
      }
      const cleanTail = stripAnsi(stderr).trim().split('\n').slice(-4).join(' | ');
      const detail = cleanTail ? ` (${cleanTail})` : '';
      reject(
        new Error(
          `Antigravity CLI did not emit quota data within ${Math.round(timeoutMs / 1000)}s (exit ${code ?? 'unknown'})${detail}`
        )
      );
    });
  });
}

function runWithScriptPty({ scriptBin, agyPath, settingsJson, outFile, cwd, timeoutMs, env }) {
  return new Promise((resolve, reject) => {
    const cmdLine = `${shellQuote(agyPath)} --settings ${shellQuote(settingsJson)}`;
    const child = spawn(scriptBin, ['-qefc', cmdLine, '/dev/null'], {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let outputTail = '';
    const onData = (chunk) => {
      outputTail += chunk.toString('utf8');
      if (outputTail.length > 4096) outputTail = outputTail.slice(-4096);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    let settled = false;
    const killGroup = () => {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore
        }
      }
      const force = setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Ignore
        }
      }, 1000);
      force.unref?.();
    };

    const pollInterval = setInterval(() => {
      const parsed = readCapturedJson(outFile);
      if (parsed?.quota && typeof parsed.quota === 'object' && Object.keys(parsed.quota).length > 0) {
        if (!settled) {
          settled = true;
          clearInterval(pollInterval);
          clearTimeout(timeoutTimer);
          killGroup();
          resolve(parsed);
        }
      }
    }, 100);

    const timeoutTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        clearInterval(pollInterval);
        killGroup();
        const cleanTail = stripAnsi(outputTail).trim().split('\n').slice(-4).join(' | ');
        const detail = cleanTail ? ` (${cleanTail})` : '';
        reject(
          new Error(`Antigravity CLI did not emit quota data within ${Math.round(timeoutMs / 1000)}s${detail}`)
        );
      }
    }, timeoutMs);

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearInterval(pollInterval);
        clearTimeout(timeoutTimer);
        reject(err);
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearInterval(pollInterval);
        clearTimeout(timeoutTimer);
        const parsed = readCapturedJson(outFile);
        if (parsed?.quota && typeof parsed.quota === 'object' && Object.keys(parsed.quota).length > 0) {
          resolve(parsed);
          return;
        }
        const cleanTail = stripAnsi(outputTail).trim().split('\n').slice(-4).join(' | ');
        const detail = cleanTail ? ` (${cleanTail})` : '';
        reject(
          new Error(
            `Antigravity CLI exited (${code ?? 'unknown'}) before reporting quota data${detail}`
          )
        );
      }
    });
  });
}

/**
 * Probes live Antigravity quota/limits via the official ephemeral
 * `agy --settings '{"statusLine": ...}'` hook inside a temporary PTY.
 * Never reads or modifies user settings.json and consumes zero LLM tokens.
 */
export async function probeAntigravityLimits({
  agyBin = 'agy',
  cwd = process.cwd(),
  timeoutMs = DEFAULT_LIMITS_TIMEOUT_MS,
  env = process.env,
} = {}) {
  const agyPath = resolveExecutable(agyBin);
  if (!agyPath) {
    throw new Error(`Antigravity CLI binary "${agyBin}" was not found on PATH.`);
  }

  const effectiveCwd = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-limits-'));
  fs.chmodSync(tmpDir, 0o700);

  const captureScript = path.join(tmpDir, 'capture.mjs');
  const outFile = path.join(tmpDir, 'payload.json');

  try {
    fs.writeFileSync(captureScript, buildCaptureHelperSource(), { mode: 0o600 });

    const command = `${shellQuote(process.execPath)} ${shellQuote(captureScript)} ${shellQuote(outFile)}`;
    const settingsJson = JSON.stringify({
      statusLine: {
        type: 'command',
        command,
      },
    });

    const childEnv = {
      ...env,
      TERM: 'xterm-256color',
      COLUMNS: '120',
      LINES: '40',
      NO_COLOR: '1',
      TGSYNC_ACP_MANAGED: '1',
    };

    const pythonBin = resolveExecutable('python3');
    const scriptBin = resolveExecutable('script');

    let rawPayload;
    if (pythonBin) {
      rawPayload = await runWithPythonPty({
        pythonBin,
        agyPath,
        settingsJson,
        outFile,
        cwd: effectiveCwd,
        timeoutMs,
        env: childEnv,
      });
    } else if (scriptBin) {
      rawPayload = await runWithScriptPty({
        scriptBin,
        agyPath,
        settingsJson,
        outFile,
        cwd: effectiveCwd,
        timeoutMs,
        env: childEnv,
      });
    } else {
      throw new Error('No PTY helper available (requires python3 or util-linux script).');
    }

    return normalizeQuotaPayload(rawPayload, { fetchedAt: new Date().toISOString() });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Single-flight, short-lived caching provider for live Antigravity quota checks.
 */
export function createLimitsProvider({
  agyBin = 'agy',
  cwd = process.cwd(),
  cacheTtlMs = DEFAULT_LIMITS_CACHE_TTL_MS,
  timeoutMs = DEFAULT_LIMITS_TIMEOUT_MS,
  probeFn = probeAntigravityLimits,
  nowFn = () => Date.now(),
} = {}) {
  let cached = null;
  let inFlight = null;

  async function getLimits({ forceRefresh = false, timeoutMs: overrideTimeoutMs } = {}) {
    const now = nowFn();
    if (!forceRefresh && cached && now - cached.fetchedAtMs < cacheTtlMs) {
      return { ...cached, fromCache: true };
    }

    if (inFlight) {
      return inFlight;
    }

    const effectiveTimeout = overrideTimeoutMs ?? timeoutMs;
    const promise = (async () => {
      const snap = await probeFn({ agyBin, cwd, timeoutMs: effectiveTimeout });
      const stamped = {
        ...snap,
        fetchedAtMs: snap.fetchedAtMs || nowFn(),
        fromCache: false,
      };
      cached = stamped;
      return stamped;
    })();

    inFlight = promise;
    try {
      return await promise;
    } finally {
      if (inFlight === promise) {
        inFlight = null;
      }
    }
  }

  function getCachedLimits() {
    return cached ? { ...cached, fromCache: true } : null;
  }

  function clearCache() {
    cached = null;
  }

  return {
    getLimits,
    getCachedLimits,
    clearCache,
  };
}
