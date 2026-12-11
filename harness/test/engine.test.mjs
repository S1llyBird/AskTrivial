import test from 'node:test';
import assert from 'node:assert/strict';
import { compactHistory, inspectHistory } from '../index.mjs';

const tool = { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } } };
const fixture = () => [
  { role: 'system', content: 'You are a coding assistant.' },
  { role: 'user', content: 'Background request. '.repeat(250) },
  { role: 'assistant', content: 'Read the relevant file.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'call_1', content: 'Old source and observation. '.repeat(150) },
  { role: 'assistant', content: 'The recent result remains visible.' },
];

test('inspection makes no completion call and reports a balanced prefix', async () => {
  const plan = await inspectHistory({ messages: fixture(), tools: [tool], config: { retainTokens: 10 } });
  assert.deepEqual(plan.compressedMessageIndexes, [1, 2, 3]);
  assert.deepEqual(plan.retainedMessageIndexes, [0, 4]);
  assert.ok(plan.estimatedInputTokens > 1000);
});

test('inspection records only supported public configuration', async () => {
  const plan = await inspectHistory({ messages: fixture(), config: { retainTokens: 10, apiKey: 'fake-test-secret', nested: { secret: 'fake' } } });
  assert.equal(Object.hasOwn(plan.config, 'apiKey'), false);
  assert.equal(Object.hasOwn(plan.config, 'nested'), false);
  assert.equal(JSON.stringify(plan).includes('fake-test-secret'), false);
});

test('official engine invokes its own prompt and replaces only the selected prefix', async () => {
  let count = 0;
  const original = fixture();
  const result = await compactHistory({ messages: original, tools: [tool], config: { compactThroughMessage: 3 },
    complete: async request => {
      count++;
      assert.equal(request.model, 'deepseek-flash');
      assert.equal(request.messages.at(-1).role, 'user');
      assert.match(request.messages.at(-1).content, /Primary Request and Intent/);
      assert.match(request.messages.at(-1).content, /drop stale ones/);
      assert.equal(request.messages[2].tool_calls[0].id, 'call_1');
      assert.equal(request.messages[3].tool_call_id, 'call_1');
      assert.equal(request.tools[0].function.name, 'read_file');
      return { content: 'The user requested a code change; a file was inspected.', finishReason: 'stop', model: 'deepseek-flash' };
    } });
  assert.equal(count, 1);
  assert.deepEqual(result.messages[0], original[0]);
  assert.deepEqual(result.messages.at(-1), original.at(-1));
  assert.equal(result.messages.length, 3);
  assert.match(result.messages[1].content, /<compacted-summary>/);
  assert.ok(result.compaction.estimatedTokensAfter < result.compaction.estimatedTokensBefore);
  assert.deepEqual(result.compaction.compressedMessageIndexes, [1, 2, 3]);
  assert.equal(result.provenance.npmVersion, '0.2.2-alpha.3');
});

test('a boundary splitting tool calls is rejected before inference', async () => {
  let calls = 0;
  await assert.rejects(compactHistory({ messages: fixture(), tools: [tool], config: { compactThroughMessage: 2 },
    complete: async () => { calls++; return { content: 'Never' }; } }), /splits a tool call/);
  assert.equal(calls, 0);
});

test('orphan tool results and incomplete transcripts are rejected', async () => {
  await assert.rejects(inspectHistory({ messages: [{ role: 'user', content: 'task' }, { role: 'tool', tool_call_id: 'unknown', content: 'x' }] }), /Orphan/);
  await assert.rejects(inspectHistory({ messages: fixture().slice(0, 3) }), /unanswered tool/);
});

test('official manual mode uses native selection and ignores retained token setting', async () => {
  const config = { mode: 'manual', retainTokens: 100000 };
  const plan = await inspectHistory({ messages: fixture(), config });
  const result = await compactHistory({ messages: fixture(), config,
    complete: async () => ({ content: 'An earlier coding request was investigated.', finishReason: 'stop' }) });
  assert.equal(result.compaction.selectionMode, 'official-compactNow');
  assert.equal(result.compaction.retainTokensIgnoredByManual, true);
  assert.deepEqual(result.compaction.compressedMessageIndexes, plan.compressedMessageIndexes);
});

test('truncated summaries are rejected by the official engine', async () => {
  await assert.rejects(compactHistory({ messages: fixture(), config: { compactThroughMessage: 3 },
    complete: async () => ({ content: 'An incomplete summary', finishReason: 'length' }) }), /token cap|MAX_TOKENS|truncated/);
});
