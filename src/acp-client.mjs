import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

const MAX_STDERR_LINES = 40;

/**
 * Low-level JSON-RPC 2.0 stdio client for Google Antigravity's native ACP server (`agy acp`).
 * Injects `TGSYNC_ACP_MANAGED=1` so legacy TgSync lifecycle hooks immediately no-op.
 */
export class AcpClient extends EventEmitter {
  constructor({
    agyBin = 'agy',
    extraArgs = [],
    sandbox = false,
    env = process.env,
    spawnImpl = spawn,
    clientInfo = { name: 'tgsync', version: '2.0.0' },
  } = {}) {
    super();
    this.agyBin = agyBin;
    this.extraArgs = Array.isArray(extraArgs) ? [...extraArgs] : [];
    this.sandbox = Boolean(sandbox);
    this.baseEnv = env;
    this.spawnImpl = spawnImpl;
    this.clientInfo = clientInfo;

    this.proc = null;
    this.stdoutBuf = '';
    this.stderrLines = [];
    this.nextId = 1;
    this.pending = new Map();
    this.initialized = false;
    this.initPromise = null;
    this.serverInfo = null;
    this.agentCapabilities = null;
    this.closing = false;
    this.permissionHandler = null;
    this.serverRequestHandler = null;
  }

  isAlive() {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  getDiagnostics() {
    return {
      alive: this.isAlive(),
      pid: this.proc?.pid ?? null,
      initialized: this.initialized,
      serverInfo: this.serverInfo,
      recentStderr: this.stderrLines.slice(-10),
    };
  }

  onPermissionRequest(handler) {
    this.permissionHandler = handler;
  }

  onServerRequest(handler) {
    this.serverRequestHandler = handler;
  }

  async ensureReady() {
    if (this.initialized && this.isAlive()) {
      return this.serverInfo;
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = this._startAndInitialize().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  async _startAndInitialize() {
    this.closing = false;
    const args = ['acp'];
    if (this.sandbox) args.push('--sandbox');
    if (this.extraArgs.length > 0) args.push(...this.extraArgs);

    const childEnv = {
      ...this.baseEnv,
      TGSYNC_ACP_MANAGED: '1',
    };

    const proc = this.spawnImpl(this.agyBin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });
    this.proc = proc;
    this.stdoutBuf = '';
    this.stderrLines = [];

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this._handleStdout(chunk));

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.stderrLines.push(trimmed);
        if (this.stderrLines.length > MAX_STDERR_LINES) {
          this.stderrLines.shift();
        }
      }
      this.emit('stderr', String(chunk));
    });

    proc.on('error', (err) => {
      this._rejectAllPending(new Error(`Failed to spawn ${this.agyBin} acp: ${err.message}`));
      this.initialized = false;
      this.emit('error_event', err);
    });

    proc.on('close', (code, signal) => {
      const wasCurrent = this.proc === proc;
      if (wasCurrent) {
        this.proc = null;
        this.initialized = false;
      }
      const stderrTail = this.stderrLines.slice(-5).join(' | ');
      const detail = stderrTail ? ` (${stderrTail})` : '';
      this._rejectAllPending(
        new Error(`agy acp exited unexpectedly (code=${code}, signal=${signal})${detail}`)
      );
      this.emit('exit', { code, signal, intentional: this.closing, stderr: stderrTail });
    });

    const initResult = await this.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: this.clientInfo,
      },
      25_000
    );

    this.initialized = true;
    this.serverInfo = initResult?.agentInfo ?? null;
    this.agentCapabilities = initResult?.agentCapabilities ?? null;
    return initResult;
  }

  _rejectAllPending(err) {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  _writeJson(payload) {
    if (!this.isAlive() || !this.proc?.stdin?.writable) {
      throw new Error('ACP server process is not running');
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  _handleStdout(chunk) {
    this.stdoutBuf += chunk;
    const lines = this.stdoutBuf.split('\n');
    this.stdoutBuf = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        this.emit('raw_line', trimmed);
        continue;
      }
      this._dispatchMessage(msg);
    }
  }

  _dispatchMessage(msg) {
    // 1. Server -> Client JSON-RPC request (has both `method` and `id`)
    if (msg.method && msg.id != null) {
      if (msg.method === 'session/request_permission') {
        if (typeof this.permissionHandler === 'function') {
          Promise.resolve(this.permissionHandler(msg)).catch((err) => {
            this.sendError(msg.id, -32000, err?.message || 'Permission handler failed');
          });
        } else {
          this.respondPermission(msg.id, { cancelled: true });
        }
        return;
      }

      if (typeof this.serverRequestHandler === 'function') {
        Promise.resolve(this.serverRequestHandler(msg)).catch((err) => {
          this.sendError(msg.id, -32000, err?.message || 'Server request handler failed');
        });
      } else {
        this.sendError(msg.id, -32601, `Method not supported by TgSync client: ${msg.method}`);
      }
      return;
    }

    // 2. Server -> Client notification (has `method`, no `id`)
    if (msg.method && msg.id == null) {
      this.emit('notification', msg);
      if (msg.method === 'session/update') {
        this.emit('session_update', msg.params);
      }
      return;
    }

    // 3. Response to a Client -> Server request
    if (msg.id != null && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `ACP error ${msg.error.code}`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  request(method, params = {}, timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.pending.has(id)) {
            this.pending.delete(id);
            reject(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
      }
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this._writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params = {}) {
    this._writeJson({ jsonrpc: '2.0', method, params });
  }

  sendResult(id, result) {
    this._writeJson({ jsonrpc: '2.0', id, result });
  }

  sendError(id, code, message) {
    this._writeJson({ jsonrpc: '2.0', id, error: { code, message } });
  }

  respondPermission(rpcId, { optionId = null, cancelled = false } = {}) {
    if (cancelled || !optionId) {
      this.sendResult(rpcId, { outcome: { outcome: 'cancelled' } });
      return;
    }
    this.sendResult(rpcId, {
      outcome: {
        outcome: 'selected',
        optionId,
      },
    });
  }

  async newSession({ cwd, mcpServers = [], additionalDirectories = [] } = {}) {
    await this.ensureReady();
    const params = {
      cwd,
      mcpServers,
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
    };
    return this.request('session/new', params, 30_000);
  }

  async resumeSession({ sessionId, cwd, mcpServers = [] } = {}) {
    await this.ensureReady();
    return this.request(
      'session/resume',
      { sessionId, cwd, mcpServers },
      30_000
    );
  }

  async listSessions() {
    await this.ensureReady();
    return this.request('session/list', {}, 20_000);
  }

  async setConfigOption({ sessionId, configId, value }) {
    await this.ensureReady();
    return this.request(
      'session/set_config_option',
      { sessionId, configId, value },
      15_000
    );
  }

  async prompt({ sessionId, prompt }) {
    await this.ensureReady();
    // Prompts can run for a long time (and wait indefinitely for user approval on mobile),
    // so do not enforce a short RPC timeout on session/prompt.
    return this.request('session/prompt', { sessionId, prompt }, 0);
  }

  async cancel({ sessionId }) {
    if (!this.isAlive()) return;
    try {
      this.notify('session/cancel', { sessionId });
    } catch {
      // Ignore if process already closed
    }
  }

  async closeSession({ sessionId }) {
    if (!this.isAlive() || !sessionId) return;
    try {
      await this.request('session/close', { sessionId }, 10_000);
    } catch {
      // Non-fatal
    }
  }

  async close() {
    this.closing = true;
    const proc = this.proc;
    this._rejectAllPending(new Error('ACP client closed'));
    if (!proc) return;
    this.proc = null;
    this.initialized = false;
    try {
      proc.stdin?.end();
    } catch {
      // Ignore
    }
    try {
      proc.kill('SIGTERM');
    } catch {
      // Ignore
    }
  }
}
