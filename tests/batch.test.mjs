import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeBatch, readSavedBatchSummary } from '../lib/batch.mjs';
const tool = { type: 'function', function: { name: 'save', parameters: { type: 'object', properties: { value: { type: 'string' } } } } };
const task = id => ({ id, origin: 'user', config: { compressor: 'dsh', model: 'offline', summaryMaxTokens: 8192, answerMaxTokens: 1024 },
  prepared: { messages: [ { id: 'fact', role: 'user', content: 'red-blue' }, { id: 'boundary', role: 'assistant', content: 'Checkpoint' }, { id: 'q', role: 'user', content: 'Suffix' } ], tools: [],
    target: { answer_source: 'user', evidence_message_ids: ['fact'] }, experiment: { case_id: id, compression_boundary_after_message_id: 'boundary', require_evidence_compressed: true },
    probes: [ { type: 'recall', question: `Recall ${id}`, scoring: { type: 'fact', accepted_answers: ['red-blue'] } },
      { type: 'use', question: `Use ${id}`, tools: [tool], scoring: { type: 'tool_call', name: 'save', arguments: { value: ['red-blue'] } } } ] } });
const compactHistory = async ({ messages, complete }) => {
  await complete({ messages, tools: [], model: 'offline', maxTokens: 8192 });
  return { summary: 'red-blue', messages: [{ role: 'user', content: 'red-blue' }], compaction: { compressedMessageIndexes: [0], retainedMessageIndexes: [1] } };
};
const answer = request => request.messages.at(-1).content.startsWith('Use')
  ? { content: '', toolCalls: [{ type: 'function', function: { name: 'save', arguments: '{"value":"red-blue"}' } }] }
  : { content: 'red-blue' };
test('concurrent batch resumes, persists one planned set and computes the same offline metrics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'asktrivial-batch-'));
  try {
    let calls = 0;
    const opts = { tasks: [task('a'), task('b'), task('c')], batchDir: join(dir, 'batch'), runsDir: join(dir, 'runs'), compactHistory,
      provenance: { test: true }, concurrency: 2, log: () => {}, complete: async r => { calls++; return answer(r); } };
    const summary = await executeBatch(opts);
    assert.equal(calls, 15);
    assert.equal(summary.groups.all.tasks.use.Acc_comp.accuracy, 1);
    assert.equal(summary.groups.all.retention.accuracy, 1);
    await executeBatch({ ...opts, concurrency: 3 });
    assert.equal(calls, 15);
    const offline = await readSavedBatchSummary(opts);
    assert.deepEqual(offline.groups, summary.groups);
    await assert.rejects(executeBatch({ ...opts, tasks: [task('other')] }), /changed/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('failed answer stage remains pending and resumes without repeating successful stages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'asktrivial-recover-'));
  try {
    let calls = 0, fail = true;
    const opts = { tasks: [task('a')], batchDir: join(dir, 'batch'), runsDir: join(dir, 'runs'), compactHistory, provenance: {}, log: () => {},
      complete: async r => { calls++; if (fail && r.messages.at(-1).content.startsWith('Use')) throw new Error('offline simulated failure'); return answer(r); } };
    await assert.rejects(executeBatch(opts), /simulated failure/);
    const state = JSON.parse(await readFile(join(dir, 'batch/state.json')));
    assert.equal(state.cases.length, 1);
    assert.equal(state.status, 'stopped_on_error');
    const partial = await readSavedBatchSummary(opts);
    assert.equal(partial.groups.all.tasks.recall.Acc_comp.accuracy, null);
    fail = false;
    const final = await executeBatch(opts);
    assert.equal(final.status, 'completed');
    assert.equal(calls, 6); // five successful stages plus exactly one failed attempt
  } finally { await rm(dir, { recursive: true, force: true }); }
});
