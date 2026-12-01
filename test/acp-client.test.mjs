import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { AcpClient } from '../src/acp-client.mjs';

function createFakeProc() {
  const proc = new EventEmitter();
  proc.pid = 4242;
  proc.killed = false;
  proc.exitCode = null;
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.written = [];
  proc.stdin.setEncoding('utf8');
  proc.stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim()) proc.written.push(JSON.parse(line));
    }
  });
  proc.kill = () => {
    proc.killed = true;
    proc.exitCode = 0;
    proc.emit('close', 0, 'SIGTERM');
  };
  proc.sendFromServer = (obj) => {
    proc.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  return proc;
}

test('AcpClient injects TGSYNC_ACP_MANAGED=1, initializes, handles split JSON chunks, permissions & updates', async () => {
  let spawnedArgs = null;
  let spawnedEnv = null;
  const fakeProc = createFakeProc();

  const client = new AcpClient({
    agyBin: 'agy',
    sandbox: true,
    spawnImpl: (bin, args, opts) => {
      spawnedArgs = { bin, args };
      spawnedEnv = opts.env;
      // Respond to initialize asynchronously using split chunks
      setTimeout(() => {
        const payload = JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
            agentCapabilities: { loadSession: true },
          },
        }) + '\n';
        fakeProc.stdout.write(payload.slice(0, 25));
        fakeProc.stdout.write(payload.slice(25));
      }, 10);
      return fakeProc;
    },
  });

  const init = await client.ensureReady();
  assert.equal(init.agentInfo.version, '1.5.20');
  assert.deepEqual(spawnedArgs, { bin: 'agy', args: ['acp', '--sandbox'] });
  assert.equal(spawnedEnv.TGSYNC_ACP_MANAGED, '1');

  // Test session/update notification
  const updates = [];
  client.on('session_update', (params) => updates.push(params));
  fakeProc.sendFromServer({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi' } } },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].update.content.text, 'Hi');

  // Test session/request_permission server -> client request & client response
  const permRequests = [];
  client.onPermissionRequest((msg) => {
    permRequests.push(msg);
    client.respondPermission(msg.id, { optionId: 'allow' });
  });
  fakeProc.sendFromServer({
    jsonrpc: '2.0',
    id: 'perm-7',
    method: 'session/request_permission',
    params: {
      sessionId: 's1',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(permRequests.length, 1);
  const reply = fakeProc.written.find((m) => m.id === 'perm-7');
  assert.deepEqual(reply, {
    jsonrpc: '2.0',
    id: 'perm-7',
    result: { outcome: { outcome: 'selected', optionId: 'allow' } },
  });

  await client.close();
  assert.equal(client.isAlive(), false);
});

test('AcpClient rejects pending requests with stderr context when subprocess crashes unexpectedly', async () => {
  const fakeProc = createFakeProc();
  const client = new AcpClient({
    spawnImpl: () => {
      setTimeout(() => {
        fakeProc.sendFromServer({
          jsonrpc: '2.0',
          id: 1,
          result: { protocolVersion: 1, agentInfo: { name: 'ACP', version: '1.5.20' } },
        });
      }, 5);
      return fakeProc;
    },
  });

  await client.ensureReady();
  const promptPromise = client.prompt({ sessionId: 's1', prompt: [{ type: 'text', text: 'hello' }] });
  // Yield one tick so async prompt() passes ensureReady() and registers the pending RPC
  await new Promise((r) => setImmediate(r));
  fakeProc.stderr.write('fatal: auth expired\n');
  await new Promise((r) => setImmediate(r));
  fakeProc.exitCode = 1;
  fakeProc.emit('close', 1, null);

  await assert.rejects(promptPromise, /exited unexpectedly.*fatal: auth expired/);
});
