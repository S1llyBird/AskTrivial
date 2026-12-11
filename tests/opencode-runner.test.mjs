import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCase } from '../lib/runner.mjs';
import { compactHistory, PROVENANCE } from '../opencode-harness/index.mjs';
import { NUDGE } from '../opencode-harness/upstream-core.mjs';

const prepared = {
  messages: [
    { id: 'system', role: 'system', content: 'Engineering assistant.' },
    { id: 'fact', role: 'user', content: 'REFERENCE_VALUE_42. ' + 'Historical engineering detail. '.repeat(200) },
    { id: 'boundary', role: 'assistant', content: 'Checkpoint reached.' },
    { id: 'later', role: 'user', content: 'FUTURE_SUFFIX_ONLY' },
    { id: 'later-reply', role: 'assistant', content: 'Continue the engineering task.' },
  ],
  tools: [], target: { evidence_message_ids: ['fact'] },
  experiment: { require_evidence_compressed: true, metrics: 'recall_use_accuracy', compression_boundary_after_message_id: 'boundary' },
  probes: [
    { type: 'recall', question: 'RECALL_PROBE', scoring: { type: 'exact', accepted_answers: ['42'] } },
    { type: 'use', question: 'USE_PROBE', scoring: { type: 'exact', accepted_answers: ['84'] } },
  ],
};
const config = { compressor: 'opencode-v2', model: 'offline-model', contextWindow: 1_000_000,
  summaryMaxTokens: 8192, answerMaxTokens: 1024, headroomTokens: 4096, temperature: 0,
  compactionMode: 'manual', thinking: { type: 'enabled', reasoning_effort: 'high' } };

test('OpenCode runner records both template attempts, replays only later suffix, and resumes without new requests', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'asktrivial-opencode-runner-'));
  const runDir = join(parent, 'run');
  const requests = [];
  const complete = async request => {
    requests.push(structuredClone({ ...request, apiKey: undefined }));
    const last = request.messages.at(-1).content;
    if (!['RECALL_PROBE', 'USE_PROBE'].includes(last)) {
      const payload = JSON.stringify(request);
      assert.ok(payload.includes('REFERENCE_VALUE_42'));
      assert.ok(!payload.includes('FUTURE_SUFFIX_ONLY'));
      assert.ok(!payload.includes('RECALL_PROBE'));
      assert.ok(!payload.includes('USE_PROBE'));
      assert.equal(request.maxTokens, 8192);
      assert.equal(request.reasoning_effort, 'high');
      return { content: last === NUDGE ? '## Important Context\n- REFERENCE_VALUE_42' : 'Bad first answer.', finishReason: 'stop' };
    }
    assert.equal(request.maxTokens, 1024);
    assert.equal(request.messages.filter(message => message.content === 'FUTURE_SUFFIX_ONLY').length, 1);
    return { content: last === 'RECALL_PROBE' ? '42' : '84', finishReason: 'stop' };
  };
  try {
    const params = { prepared, config, runDir, complete, compactHistory, provenance: PROVENANCE };
    const report = await runCase(params);
    assert.equal(report.status, 'completed');
    assert.equal(requests.length, 6);
    assert.equal(report.compaction.summaryCalls, 2);
    assert.equal(report.compaction.templateNudges, 1);
    assert.ok(report.evidence_compaction.every(evidence => evidence.compressed));
    const attempts = await readdir(join(runDir, 'summary-calls'));
    assert.equal(attempts.length, 1);
    const files = await readdir(join(runDir, 'summary-calls', attempts[0]));
    assert.deepEqual(files.sort(), ['001.request.json', '001.response.json', '002.request.json', '002.response.json']);
    const first = JSON.parse(await readFile(join(runDir, 'summary-calls', attempts[0], '001.response.json')));
    assert.equal(first.content, 'Bad first answer.');
    const final = JSON.parse(await readFile(join(runDir, 'summary.response.json')));
    assert.match(final.content, /Important Context/);
    const manifest = JSON.parse(await readFile(join(runDir, 'manifest.json')));
    assert.match(manifest.protocol, /source-extracted/);
    await runCase({ ...params, resume: true });
    assert.equal(requests.length, 6);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test('OpenCode runner retains failed template calls across a resumed compaction', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'asktrivial-opencode-resume-'));
  const runDir = join(parent, 'run');
  try {
    const params = { prepared, config, runDir, compactHistory, provenance: PROVENANCE };
    await assert.rejects(runCase({ ...params, complete: async () => ({ content: 'No template.', finishReason: 'stop' }) }), /template/);
    let calls = 0;
    await runCase({ ...params, resume: true, complete: async request => {
      calls++;
      const last = request.messages.at(-1).content;
      return { content: last === 'RECALL_PROBE' ? '42' : last === 'USE_PROBE' ? '84'
        : '## Important Context\n- REFERENCE_VALUE_42', finishReason: 'stop' };
    } });
    assert.equal(calls, 5);
    const attempts = await readdir(join(runDir, 'summary-calls'));
    assert.equal(attempts.length, 2);
    const logs = await Promise.all(attempts.map(attempt => readdir(join(runDir, 'summary-calls', attempt))));
    assert.deepEqual(logs.map(files => files.length).sort(), [2, 4]);
  } finally { await rm(parent, { recursive: true, force: true }); }
});
