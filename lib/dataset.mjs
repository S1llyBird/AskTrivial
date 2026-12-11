import { readFile, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { sha256, validateHistory } from './case.mjs';

export async function containedPath(root, name) {
  if (typeof name !== 'string' || !name || isAbsolute(name)) throw new Error('Dataset paths must be relative');
  const base = await realpath(root), path = await realpath(resolve(base, name));
  const rel = relative(base, path);
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error('Dataset path leaves its root');
  return path;
}

export async function loadManifest(datasetDir) {
  const manifest = JSON.parse(await readFile(await containedPath(datasetDir, 'manifest.json'), 'utf8'));
  if (manifest.schema_version !== 1 || !Array.isArray(manifest.records) || !manifest.records.length
    || manifest.cases !== manifest.records.length || new Set(manifest.records.map(r => r.case_id)).size !== manifest.cases) throw new Error('Invalid manifest case count or duplicate ids');
  for (const row of manifest.records) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(row.case_id) || !['user', 'agent', 'tool'].includes(row.answer_source)
      || typeof row.case_file !== 'string' || !/^[a-f0-9]{64}$/.test(row.case_sha256)) throw new Error('Manifest requires case_id, answer_source, case_file and case_sha256');
  }
  // Official splits retain their fixed 600-case design. Small external fixtures may use other ids.
  if (['asktrivial-opq-600', 'asktrivial-opq-600-ontopic', 'asktrivial-opq-600-similar'].includes(manifest.id)) {
    if (manifest.cases !== 600) throw new Error('Official split requires 600 cases');
    for (const role of ['user', 'agent', 'tool']) if (manifest.records.filter(r => r.answer_source === role).length !== 200) throw new Error('Official split requires 200 cases per source');
  }
  return manifest;
}

export function validateCase(prepared, row) {
  if (prepared.schema_version !== 1 || prepared.reasoningPolicy !== 'exclude_source_reasoning_content') throw new Error('Invalid case schema or reasoning policy');
  validateHistory(prepared);
  const target = prepared.target, exp = prepared.experiment;
  if (exp?.case_id !== row.case_id || target?.answer_source !== row.answer_source || exp?.answer_source !== row.answer_source) throw new Error('Case identity/source mismatch');
  if (!['single', 'similar'].includes(target.configuration) || !['on', 'off'].includes(target.topic) || target.consumed !== false) throw new Error('Invalid target design');
  if (!Array.isArray(prepared.tools) || !Array.isArray(prepared.probes) || prepared.probes.length !== 2 || new Set(prepared.probes.map(p => p.type)).size !== 2) throw new Error('Exactly two independent Recall/Use probes required');
  const recall = prepared.probes.find(p => p.type === 'recall'), use = prepared.probes.find(p => p.type === 'use');
  if (!recall?.question?.trim() || !use?.question?.trim() || !['fact', 'exact'].includes(recall.scoring?.type)
    || !Array.isArray(recall.scoring.accepted_answers) || !recall.scoring.accepted_answers.length
    || recall.scoring.accepted_answers.some(a => typeof a !== 'string' || !a.trim()) || recall.tools?.length) throw new Error('Invalid Recall probe');
  if (use.scoring?.type !== 'tool_call' || !Array.isArray(use.tools) || !use.tools.some(t => t.type === 'function' && t.function?.name === use.scoring.name)
    || !use.scoring.arguments || !Object.keys(use.scoring.arguments).length
    || Object.values(use.scoring.arguments).some(v => !Array.isArray(v) || !v.length || v.some(a => !['string', 'number', 'boolean'].includes(typeof a)))) throw new Error('Invalid Use probe');
  const evidence = target.evidence_message_ids;
  const role = { user: 'user', agent: 'assistant', tool: 'tool' }[row.answer_source];
  if (!Array.isArray(evidence) || !evidence.length || evidence.some(id => prepared.messages.find(m => m.id === id)?.role !== role)) throw new Error('Invalid target evidence');
  if (!exp.require_evidence_compressed || !exp.require_trivial_block_compressed || exp.compression_count !== 1 || exp.future_probe_visibility_to_compactor !== false
    || typeof exp.compression_boundary_after_message_id !== 'string') throw new Error('Invalid one-compaction isolation protocol');
  const boundary = prepared.messages.findIndex(m => m.id === exp.compression_boundary_after_message_id);
  if (boundary < 0) throw new Error('Compaction boundary not found');
  validateHistory({ messages: prepared.messages.slice(0, boundary + 1) });
  if (exp.opq?.ask_end_exclusive !== prepared.messages.length) throw new Error('Case must end exactly at the recorded Ask boundary');
  if (exp.opq?.compact_end_exclusive !== boundary + 1) throw new Error('Compaction index mismatch');
  return prepared;
}

export async function readCase(datasetDir, row) {
  const bytes = await readFile(await containedPath(datasetDir, row.case_file));
  if (sha256(bytes) !== row.case_sha256) throw new Error(`${row.case_id}: case_sha256 mismatch`);
  return validateCase(JSON.parse(bytes), row);
}
