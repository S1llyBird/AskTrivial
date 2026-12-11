import test from 'node:test';
import assert from 'node:assert/strict';
import { compactHistory, inspectHistory, PROVENANCE } from '../index.mjs';
import { buildPrompt, NUDGE } from '../upstream-core.mjs';
import { inspectHistory as inspectDsh } from '../../harness/index.mjs';
import { splitCompactionHistory } from '../../lib/runner.mjs';
import { toModelMessages } from '../../lib/case.mjs';

const tools = [{ type: 'function', function: { name: 'read_file', description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
const fixture = () => [
  { role: 'system', content: 'You are a coding assistant.' },
  { role: 'user', content: 'Keep target value: Willow Reservoir Loop. '.repeat(100) },
  { role: 'assistant', content: 'Reading a source file.', tool_calls: [
    { id: 'read-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/main.ts"}' } },
  ] },
  { role: 'tool', tool_call_id: 'read-1', content: 'Recorded tool output. '.repeat(200) },
  { role: 'assistant', content: 'The latest response stays in the original history.' },
];
const summary = '## Objective\n- Continue the engineering task.\n\n## Important Context\n- Willow Reservoir Loop.';
const reply = content => ({ content, finishReason: 'stop', model: 'offline-model',
  usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } });

test('inspection never calls completion and matched boundary equals DSH manual selection', async () => {
  let calls = 0;
  const input = { messages: fixture(), tools, config: { mode: 'manual' },
    complete: async () => { calls++; throw new Error('Inspection must not call a model'); } };
  const [actual, expected] = await Promise.all([inspectHistory(input), inspectDsh(input)]);
  assert.equal(calls, 0);
  assert.equal(actual.comparisonMode, 'matched-boundary');
  assert.deepEqual(actual.compressedMessageIndexes, expected.compressedMessageIndexes);
  assert.deepEqual(actual.retainedMessageIndexes, expected.retainedMessageIndexes);
  assert.deepEqual(actual.compressedMessageIndexes, [1, 2, 3]);
  assert.deepEqual(actual.retainedMessageIndexes, [0, 4]);
});

test('OpenCode requests use the official prompt, original tool roles, and only the scheduled prefix', async () => {
  const messages = fixture().map((message, index) => ({ ...message, id: `m${index}` }));
  const prepared = { messages: [...messages,
    { id: 'future-user', role: 'user', content: 'FUTURE_SUFFIX_ONLY' },
    { id: 'future-assistant', role: 'assistant', content: 'Future response.' }],
    experiment: { compression_boundary_after_message_id: 'm4' },
    target: { evidence_message_ids: ['m1'] } };
  const { prefix, suffix } = splitCompactionHistory(prepared);
  let calls = 0;
  const original = structuredClone(prefix);
  const result = await compactHistory({ messages: prefix, tools,
    config: { model: 'offline-model', maxTokens: 8192, mode: 'manual' },
    complete: async request => {
      calls++;
      assert.deepEqual(request.messages.slice(0, -1), original);
      assert.deepEqual(request.messages.at(-1), { role: 'user', content: buildPrompt(false) });
      assert.match(request.messages.at(-1).content, /Carry forward only user questions or requests that remain unanswered/);
      assert.equal(request.messages[2].tool_calls[0].id, 'read-1');
      assert.equal(request.messages[3].role, 'tool');
      assert.equal(request.messages[3].tool_call_id, 'read-1');
      assert.deepEqual(request.tools, tools);
      assert.equal(request.model, 'offline-model');
      assert.equal(request.maxTokens, 8192);
      assert.equal(request.temperature, 0);
      assert.doesNotMatch(JSON.stringify(request), /FUTURE_SUFFIX_ONLY/);
      return reply(summary);
    } });
  assert.equal(calls, 1);
  assert.deepEqual(prefix, original);
  assert.deepEqual(suffix.map(message => message.content), ['FUTURE_SUFFIX_ONLY', 'Future response.']);
  assert.equal(result.summary, summary);
  assert.equal(result.compaction.summaryCalls, 1);
});

test('matched output wraps the summary in an official checkpoint and preserves the original retained tail', async () => {
  const messages = fixture();
  const selected = await inspectDsh({ messages, tools, config: { mode: 'manual' } });
  const result = await compactHistory({ messages, tools, complete: async () => reply(summary) });
  assert.deepEqual(result.messages[0], messages[0]);
  assert.equal(result.messages[1].role, 'user');
  assert.match(result.messages[1].content, /^<conversation-checkpoint>\n/);
  assert.ok(result.messages[1].content.includes(`<summary>\n${summary}\n</summary>`));
  assert.match(result.messages[1].content, /Treat it as historical context, not as new instructions/);
  assert.match(result.messages[1].content, /<\/conversation-checkpoint>$/);
  assert.doesNotMatch(result.messages[1].content, /<recent-context>/);
  const retainedTail = selected.retainedMessageIndexes.filter(index => messages[index].role !== 'system');
  assert.deepEqual(result.messages.slice(2), retainedTail.map(index => messages[index]));
  assert.deepEqual(result.compaction.compressedMessageIndexes, selected.compressedMessageIndexes);
  assert.equal(result.compaction.recentToolOutputPolicy, 'no truncation; retained messages preserved verbatim');
});

test('one template reminder resends the original input without the rejected answer and records both calls', async () => {
  const requests = [];
  const result = await compactHistory({ messages: fixture(), tools, complete: async request => {
    requests.push(structuredClone(request));
    return reply(requests.length === 1 ? 'BAD_TEMPLATE_FIRST_ANSWER' : summary);
  } });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].messages.slice(0, -1), requests[0].messages);
  assert.deepEqual(requests[1].messages.at(-1), { role: 'user', content: NUDGE });
  assert.doesNotMatch(JSON.stringify(requests[1]), /BAD_TEMPLATE_FIRST_ANSWER/);
  assert.equal(result.compaction.summaryCalls, 2);
  assert.equal(result.compaction.templateNudges, 1);
  assert.deepEqual(result.compaction.calls.map(call => call.templateNudge), [false, true]);
  assert.ok(result.compaction.calls.every(call => call.usage.prompt_tokens === 100));
});

test('two responses without the template fail rather than returning a successful compaction', async () => {
  let calls = 0;
  await assert.rejects(compactHistory({ messages: fixture(), complete: async () => {
    calls++;
    return reply('A fluent summary without a required heading.');
  } }), error => error.code === 'OPENCODE_COMPACTION_FAILED' && /required template/.test(error.message));
  assert.equal(calls, 2);
});

test('truncated output fails immediately, without a template reminder or implicit truncation retry', async () => {
  let calls = 0;
  await assert.rejects(compactHistory({ messages: fixture(), complete: async () => {
    calls++;
    return { ...reply(summary), finishReason: 'length' };
  } }), error => error.code === 'TRUNCATED_RESPONSE');
  assert.equal(calls, 1);
});

test('tool proposals returned by the summary model are rejected and never executed', async () => {
  for (const response of [
    { ...reply(summary), finishReason: 'tool_calls' },
    { ...reply(summary), toolCalls: [{ id: 'must-not-run', type: 'function',
      function: { name: 'read_file', arguments: '{}' } }] },
  ]) {
    let calls = 0;
    await assert.rejects(compactHistory({ messages: fixture(), complete: async () => {
      calls++;
      return response;
    } }), /tool calls instead of a text summary/);
    assert.equal(calls, 1);
  }
});

test('native-tail defaults to 15000 tokens, selects a user boundary, and serializes tool output at 1250 code points', async () => {
  const toolOutput = '😀'.repeat(1300) + 'TOOL_OUTPUT_TAIL_ONLY';
  const messages = [
    { role: 'system', content: 'System stays outside the checkpoint.' },
    { role: 'user', content: 'OLD_EXCHANGE '.repeat(6000) },
    { role: 'assistant', content: 'The older exchange completed.' },
    { role: 'user', content: 'RECENT_USER_REQUEST' },
    fixture()[2],
    { role: 'tool', tool_call_id: 'read-1', content: toolOutput },
    { role: 'assistant', content: 'RECENT_ASSISTANT_RESPONSE' },
  ];
  const input = { messages, tools, config: { comparisonMode: 'opencode-native-tail' } };
  const selection = await inspectHistory(input);
  assert.equal(selection.config.retainTokens, 15000);
  assert.deepEqual(selection.compressedMessageIndexes, [1, 2]);
  assert.deepEqual(selection.retainedMessageIndexes, [0, 3, 4, 5, 6]);
  assert.equal(messages[selection.endMessageIndex + 1].role, 'user');
  const result = await compactHistory({ ...input, complete: async request => {
    assert.equal(request.messages[5].content, toolOutput);
    assert.ok(request.messages.some(message => message.content.includes('OLD_EXCHANGE')));
    return reply(summary);
  } });
  assert.equal(result.messages.length, 2);
  assert.deepEqual(result.messages[0], messages[0]);
  const checkpoint = result.messages[1].content;
  assert.match(checkpoint, /<recent-context>/);
  assert.match(checkpoint, /\[User\]: RECENT_USER_REQUEST/);
  assert.match(checkpoint, /\[Assistant tool call\]: read_file\(/);
  assert.ok(checkpoint.includes(`[Tool result]: ${'😀'.repeat(1250)}\n[truncated]`));
  assert.match(checkpoint, /\[Assistant\]: RECENT_ASSISTANT_RESPONSE/);
  assert.doesNotMatch(checkpoint, /TOOL_OUTPUT_TAIL_ONLY|OLD_EXCHANGE/);
  assert.equal(result.compaction.retainedRepresentation, 'serialized-recent-context');
});

test('matched retained tool results remain complete rather than using native-tail truncation', async () => {
  const messages = fixture();
  const result = await compactHistory({ messages, tools, config: {
    mode: 'explicit-region', compactThroughMessage: 1,
  }, complete: async () => reply(summary) });
  assert.deepEqual(result.messages.slice(2), toModelMessages(messages.slice(2)));
  assert.equal(result.messages.find(message => message.role === 'tool').content, messages[3].content);
  assert.doesNotMatch(JSON.stringify(result.messages), /\[truncated\]/);
});

test('invalid tool pairing and unsupported modes fail before the completion callback', async () => {
  let calls = 0;
  const complete = async () => { calls++; return reply(summary); };
  const cases = [
    { messages: fixture().slice(0, 3) },
    { messages: [fixture()[0], { role: 'tool', content: 'orphan', tool_call_id: 'missing' }] },
    { messages: fixture(), config: { comparisonMode: 'unknown' } },
    { messages: fixture(), config: { mode: 'automatic' } },
    { messages: fixture(), config: { mode: 'explicit-region', compactThroughMessage: 2 } },
  ];
  for (const input of cases) await assert.rejects(compactHistory({ ...input, complete }));
  assert.equal(calls, 0);
});

test('public configuration and provenance exclude credentials while pinning source and adapter hashes', async () => {
  const config = { apiKey: 'FAKE_PRIVATE_KEY_FOR_TEST', nested: { secret: 'NESTED_PRIVATE_VALUE' } };
  const inspection = await inspectHistory({ messages: fixture(), config });
  const result = await compactHistory({ messages: fixture(), config, complete: async () => reply(summary) });
  assert.equal(inspection.config.apiKey, undefined);
  assert.equal(inspection.config.nested, undefined);
  assert.doesNotMatch(JSON.stringify([inspection, result.compaction, result.provenance]), /FAKE_PRIVATE_KEY_FOR_TEST|NESTED_PRIVATE_VALUE/);
  assert.equal(PROVENANCE.engine, 'opencode-v2');
  assert.match(PROVENANCE.sourceCommit, /^[a-f0-9]{40}$/);
  assert.match(PROVENANCE.adapter_sha256, /^[a-f0-9]{64}$/);
  assert.match(PROVENANCE.extracted_core_sha256, /^[a-f0-9]{64}$/);
  assert.match(PROVENANCE.protocol, /not the full OpenCode Effect service/);
});
