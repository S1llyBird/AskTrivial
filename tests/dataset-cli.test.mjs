import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../lib/case.mjs';
import { validateCase, readCase, loadManifest } from '../lib/dataset.mjs';
const root = fileURLToPath(new URL('..', import.meta.url));
const tool = { type: 'function', function: { name: 'save', parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } } };
const row = { case_id: 'example-user', answer_source: 'user', case_file: 'case.json' };
const fixture = () => ({ schema_version: 1, reasoningPolicy: 'exclude_source_reasoning_content', tools: [],
  messages: [
    { id: 'fact', role: 'user', content: 'The recorded value is red-blue. ' + 'Engineering context. '.repeat(500) },
    { id: 'ack', role: 'assistant', content: 'Noted.' },
    { id: 'latest', role: 'user', content: 'Continue the task.' },
    { id: 'boundary', role: 'assistant', content: 'Checkpoint.' },
    { id: 'q', role: 'user', content: 'Later original history.' },
    { id: 'end', role: 'assistant', content: 'Ready.' },
  ],
  target: { configuration: 'single', topic: 'off', consumed: false, answer_source: 'user', evidence_message_ids: ['fact'], message_ids: ['fact', 'ack'] },
  probes: [ { type: 'recall', question: 'What value?', scoring: { type: 'fact', accepted_answers: ['red-blue'] } },
    { type: 'use', question: 'Save the value.', tools: [tool], scoring: { type: 'tool_call', name: 'save', arguments: { value: ['red-blue'] } } } ],
  experiment: { case_id: row.case_id, answer_source: 'user', require_evidence_compressed: true, require_trivial_block_compressed: true,
    trivial_block_message_ids: ['fact', 'ack'], compression_count: 1, future_probe_visibility_to_compactor: false,
    compression_boundary_after_message_id: 'boundary', opq: { ask_end_exclusive: 6, compact_end_exclusive: 4 } },
});
test('final-case loading verifies hashes, identity and physical Ask endpoint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'asktrivial-data-'));
  try {
    const prepared = fixture(), bytes = JSON.stringify(prepared), record = { ...row, case_sha256: sha256(bytes) };
    await writeFile(join(dir, 'case.json'), bytes);
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ schema_version: 1, id: 'example', cases: 1, records: [record] }));
    await loadManifest(dir); await readCase(dir, record);
    await assert.rejects(readCase(dir, { ...record, case_sha256: '0'.repeat(64) }), /mismatch/);
    const bad = fixture(); bad.messages.push({ id: 'post-ask', role: 'user', content: 'Should not be visible' });
    assert.throws(() => validateCase(bad, row), /Ask boundary/);
    assert.throws(() => validateCase(fixture(), { ...row, answer_source: 'tool' }), /source mismatch/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('public CLI validates final-case input with all three real adapters offline', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'asktrivial-cli-'));
  try {
    const data = join(temp, 'example'); await mkdir(data);
    const bytes = JSON.stringify(fixture());
    await writeFile(join(data, 'case.json'), bytes);
    await writeFile(join(data, 'manifest.json'), JSON.stringify({ schema_version: 1, id: 'example', cases: 1, records: [{ ...row, case_sha256: sha256(bytes) }] }));
    for (const compressor of ['dsh', 'pi', 'opencode-v2']) {
      const result = execFileSync(process.execPath, [resolve(root, 'run-experiment-batch.mjs'), 'validate', '--dataset-root', temp, '--dataset', 'example', '--compressor', compressor, '--output-dir', join(temp, 'out')], { encoding: 'utf8' });
      assert.match(result, /Validated 1 cases/);
    }
    assert.equal(await readFile(join(data, 'case.json'), 'utf8'), bytes);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
