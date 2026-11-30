import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  mirrorToolUpdate,
  parseAskQuestionArgs,
  parseUserInputContent,
  readTranscriptNewSteps,
  selectInitialSteps,
  shouldMirrorToolUpdate,
  stripToolTimestamps,
  syncConversationTranscript,
} from '../src/transcript.mjs';

function createMockClient() {
  const sent = [];
  return {
    sent,
    async sendMessage({ chatId, html, disableNotification }) {
      sent.push({ chatId, html, disableNotification });
      return { message_id: sent.length };
    },
  };
}

test('parseUserInputContent extracts <USER_REQUEST> and strips metadata wrappers', () => {
  const wrapped = [
    '<USER_REQUEST>',
    "Let's translate full conversation",
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    'The current local time is: 2026-11-29T23:10:00+02:00.',
    '</ADDITIONAL_METADATA>',
    '<USER_SETTINGS_CHANGE>',
    'Changed model',
    '</USER_SETTINGS_CHANGE>',
  ].join('\n');

  assert.equal(parseUserInputContent(wrapped), "Let's translate full conversation");

  const withoutReqTag = 'Plain prompt\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>';
  assert.equal(parseUserInputContent(withoutReqTag), 'Plain prompt');
});

test('parseAskQuestionArgs handles array, JSON string, and double-encoded JSON string', () => {
  const arr = [{ question: 'Pick one?', options: ['A', 'B'] }];
  assert.deepEqual(parseAskQuestionArgs({ questions: arr }), arr);
  assert.deepEqual(parseAskQuestionArgs({ questions: JSON.stringify(arr) }), arr);
  assert.deepEqual(parseAskQuestionArgs({ questions: JSON.stringify(JSON.stringify(arr)) }), arr);
});

test('stripToolTimestamps removes leading Created At / Completed At headers', () => {
  const raw = [
    'Created At: 2026-11-29T23:10:14+02:00',
    'Completed At: 2026-11-29T23:13:22+02:00',
    'Created At: 2026-11-29T23:10:14+02:00',
    'Completed At: 2026-11-29T23:13:22+02:00',
    'A1: (Recommended) Stream/mirror the full Antigravity conversation',
  ].join('\n');

  assert.equal(
    stripToolTimestamps(raw),
    'A1: (Recommended) Stream/mirror the full Antigravity conversation'
  );
});

test('readTranscriptNewSteps resolves truncated_fields from transcript_full.jsonl and stops before RUNNING steps', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-transcript-'));
  try {
    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    const fullPath = path.join(tmpDir, 'transcript_full.jsonl');

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Short truncated...',
          truncated_fields: ['content'],
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'RUNNING',
          content: 'Still generating',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Should wait until step 1 finishes',
        }),
      ].join('\n') + '\n'
    );

    fs.writeFileSync(
      fullPath,
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Full untruncated assistant response!',
      }) + '\n'
    );

    const steps = readTranscriptNewSteps(transcriptPath, -1);
    assert.equal(steps.length, 1);
    assert.equal(steps[0].step_index, 0);
    assert.equal(steps[0].content, 'Full untruncated assistant response!');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('syncConversationTranscript deduplicates PreInvocation lastUserInput, mirrors questions & answers, and prevents duplicates under parallel calls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-sync-'));
  const stateDir = path.join(tmpDir, 'state');
  const transcriptPath = path.join(tmpDir, 'transcript.jsonl');

  try {
    const client = createMockClient();
    const config = {
      stateDir,
      chatId: '423098794',
      stream: {
        enabled: true,
        sessionStart: true,
        userMessages: true,
        agentMessages: true,
        agentQuestions: true,
        includeThinking: false,
        toolUpdates: 'summary',
        stopErrors: true,
        disableNotificationForTools: true,
      },
    };

    const basePayload = {
      conversationId: 'conv-abc',
      workspacePaths: ['/Users/dev/TgSync'],
      transcriptPath,
    };

    // 1. PreInvocation arrives before transcript has USER_INPUT
    await syncConversationTranscript(
      { ...basePayload, lastUserInput: '<USER_REQUEST>\nBuild TgSync\n</USER_REQUEST>' },
      config,
      client,
      { event: 'PreInvocation' }
    );
    assert.equal(client.sent.length, 1);
    assert.ok(client.sent[0].html.includes('Build TgSync'));
    assert.equal(client.sent[0].disableNotification, true);

    // 2. Transcript gets USER_INPUT (same text -> deduplicated!), ask_question, A1 answer, and final response
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>\nBuild TgSync\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: 'Internal chain of thought',
          content: '',
          tool_calls: [
            {
              name: 'ask_question',
              args: {
                questions: JSON.stringify([{ question: 'Choose mode?', options: ['Stream', 'Confirm only'] }]),
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created At: 2026-11-29T23:10:00+02:00\nA1: Stream',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Done! Everything is synced.',
        }),
      ].join('\n') + '\n'
    );

    // Fire 3 concurrent sync calls at once
    await Promise.all([
      syncConversationTranscript(basePayload, config, client, { event: 'PostToolUse' }),
      syncConversationTranscript(basePayload, config, client, { event: 'PostInvocation' }),
      syncConversationTranscript(basePayload, config, client, { event: 'Stop' }),
    ]);

    // Expected total messages: 1 (User) + 1 (Question) + 1 (Answer) + 1 (Agent Reply) = 4
    // Thinking should NOT be sent because includeThinking is false
    assert.equal(client.sent.length, 4);
    assert.ok(client.sent[1].html.includes('Choose mode?'));
    assert.equal(client.sent[1].disableNotification, false);
    assert.ok(client.sent[2].html.includes('A1: Stream'));
    assert.equal(client.sent[2].disableNotification, true);
    assert.ok(client.sent[3].html.includes('Done! Everything is synced.'));
    assert.equal(client.sent[3].disableNotification, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('shouldMirrorToolUpdate and mirrorToolUpdate respect verbosity modes', async () => {
  assert.equal(shouldMirrorToolUpdate('read_file', '', 'summary'), false);
  assert.equal(shouldMirrorToolUpdate('read_file', 'ENOENT', 'summary'), true);
  assert.equal(shouldMirrorToolUpdate('run_command', '', 'summary'), true);
  assert.equal(shouldMirrorToolUpdate('run_command', '', 'errors_only'), false);
  assert.equal(shouldMirrorToolUpdate('run_command', 'exit 1', 'errors_only'), true);
  assert.equal(shouldMirrorToolUpdate('read_file', '', 'all'), true);
  assert.equal(shouldMirrorToolUpdate('run_command', 'exit 1', 'off'), false);

  const client = createMockClient();
  const config = {
    chatId: '423098794',
    stream: {
      enabled: true,
      toolUpdates: 'summary',
      disableNotificationForTools: true,
    },
  };

  await mirrorToolUpdate({
    workspacePaths: ['/Users/dev/TgSync'],
    toolCall: { name: 'read_file', args: { Path: '/Users/dev/TgSync/README.md' } },
  }, config, client);
  assert.equal(client.sent.length, 0);

  await mirrorToolUpdate({
    workspacePaths: ['/Users/dev/TgSync'],
    toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
  }, config, client);
  assert.equal(client.sent.length, 1);
  assert.equal(client.sent[0].disableNotification, true);
  assert.ok(client.sent[0].html.includes('npm test'));
});

test('backfillOnAttach latest_turn skips prior turns on first attach while full and none behave as configured', async () => {
  const steps = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nOld prompt 1\n</USER_REQUEST>' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Old reply 1' },
    { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nLatest prompt 2\n</USER_REQUEST>' },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Latest reply 2' },
  ];

  // 1. selectInitialSteps unit assertions
  const latestSlice = selectInitialSteps(steps, { mode: 'latest_turn' });
  assert.deepEqual(latestSlice.stepsToProcess.map((s) => s.step_index), [2, 3]);
  assert.equal(latestSlice.skippedUpToStepIndex, 1);

  const preInvNewTurn = selectInitialSteps(steps, {
    mode: 'latest_turn',
    event: 'PreInvocation',
    lastUserInput: '<USER_REQUEST>\nBrand new turn 3\n</USER_REQUEST>',
  });
  assert.deepEqual(preInvNewTurn.stepsToProcess, []);
  assert.equal(preInvNewTurn.skippedUpToStepIndex, 3);

  const noneSlice = selectInitialSteps(steps, { mode: 'none' });
  assert.deepEqual(noneSlice.stepsToProcess, []);
  assert.equal(noneSlice.skippedUpToStepIndex, 3);

  const fullSlice = selectInitialSteps(steps, { mode: 'full' });
  assert.equal(fullSlice.stepsToProcess.length, 4);
  assert.equal(fullSlice.skippedUpToStepIndex, -1);

  // 2. End-to-end syncConversationTranscript on first attach with PreInvocation -> Stop
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-backfill-'));
  const stateDir = path.join(tmpDir, 'state');
  const transcriptPath = path.join(tmpDir, 'transcript.jsonl');

  try {
    fs.writeFileSync(transcriptPath, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
    const client = createMockClient();
    const config = {
      stateDir,
      chatId: '423098794',
      stream: {
        enabled: true,
        backfillOnAttach: 'latest_turn',
        userMessages: true,
        agentMessages: true,
        agentQuestions: true,
      },
    };
    const payload = {
      conversationId: 'conv-existing',
      workspacePaths: ['/Users/dev/TgSync'],
      transcriptPath,
      lastUserInput: '<USER_REQUEST>\nBrand new turn 3\n</USER_REQUEST>',
    };

    await syncConversationTranscript(payload, config, client, { event: 'PreInvocation' });
    assert.equal(client.sent.length, 1);
    assert.ok(client.sent[0].html.includes('Brand new turn 3'));
    assert.ok(!client.sent[0].html.includes('Old prompt 1'));

    // Next turn steps arrive in transcript.jsonl -> only turn 3 reply should emit
    fs.appendFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 4,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>\nBrand new turn 3\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Turn 3 reply!',
        }),
      ].join('\n') + '\n'
    );

    await syncConversationTranscript(payload, config, client, { event: 'Stop' });
    assert.equal(client.sent.length, 2);
    assert.ok(client.sent[1].html.includes('Turn 3 reply!'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
