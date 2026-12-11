#!/usr/bin/env node
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifest, readCase } from './lib/dataset.mjs';
import { harnessConfig, splitCompactionHistory, assertSimilarTrivialCompressed, assertTrivialBlockCompressed } from './lib/runner.mjs';
import { sha256 } from './lib/case.mjs';
import { executeBatch, readSavedBatchSummary, renderBatchSummary } from './lib/batch.mjs';
import { formatError } from './lib/errors.mjs';
const ROOT = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2), command = argv[0] ?? 'help';
const allowed = new Set(['--dataset-root', '--dataset', '--output-dir', '--batch', '--compressor', '--config', '--concurrency', '--env-file']);
const opts = {};
async function main() {
  if (!['help', 'list', 'validate', 'prepare', 'run', 'status'].includes(command) || (argv.length && argv.length % 2 !== 1)) throw new Error('Invalid command/options; run help');
  for (let i = 1; i < argv.length; i += 2) {
    if (!allowed.has(argv[i]) || opts[argv[i]] || !argv[i + 1]?.trim()) throw new Error(`Invalid option: ${argv[i]}`);
    opts[argv[i]] = argv[i + 1];
  }
  if (command === 'help') {
    console.log(`AskTrivial benchmark (Node >=24)
node run-experiment-batch.mjs <list|validate|run|status> [options]
  --dataset-root PATH     Directory containing final published dataset splits
  --dataset NAME          Default: asktrivial-opq-600
  --compressor NAME       dsh (default), pi, opencode-v2
  --config FILE           Model configuration (required for run)
  --batch NAME            Unique experiment name (required for run/status)
  --output-dir PATH       Default: ./outputs
  --concurrency N         1–32; default 8; can change on resume
  --env-file PATH         Default: release directory .env; read only for run
validate (alias prepare) checks final cases and selected regions offline; no injection.`);
    return;
  }
  const compressor = opts['--compressor'] ?? 'dsh';
  if (!['dsh', 'pi', 'opencode-v2'].includes(compressor)) throw new Error('Unknown compressor');
  const outputDir = resolve(opts['--output-dir'] ?? 'outputs'), runsDir = join(outputDir, 'runs');
  const batch = opts['--batch'];
  if (['run', 'status'].includes(command) && !batch) throw new Error('--batch is required');
  if (batch && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(batch)) throw new Error('Invalid batch name');
  const batchDir = batch && join(outputDir, 'batches', batch);
  if (command === 'status') { console.log(renderBatchSummary(await readSavedBatchSummary({ batchDir, runsDir }))); return; }
  const dataset = opts['--dataset'] ?? 'asktrivial-opq-600';
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(dataset)) throw new Error('Invalid dataset name');
  const datasetDir = resolve(opts['--dataset-root'] ?? 'datasets', dataset);
  const manifest = await loadManifest(datasetDir);
  if (command === 'list') { console.table(manifest.records.map(r => ({ case: r.case_id, source: r.answer_source }))); return; }
  if (command === 'run' && !opts['--config']) throw new Error('--config is required for run');
  const supplied = opts['--config'] ? JSON.parse(await readFile(resolve(opts['--config']), 'utf8')) : {};
  const config = { provider: 'deepseek', contextWindow: 1000000, model: 'offline-validation',
    summaryMaxTokens: 8192, answerMaxTokens: 1024, headroomTokens: 4096, timeoutMs: 180000,
    temperature: 0, thinking: { type: 'disabled' }, requestFormat: 'default',
    compactionMode: 'manual', auto: false, toolResultPruner: false,
    reasoningPolicy: 'exclude_source_reasoning_content', compressor };
  for (const [key, value] of Object.entries(supplied)) {
    if (!['baseUrl', 'model', 'apiKeyEnv', 'thinking', 'requestFormat', 'summaryMaxTokens', 'answerMaxTokens', 'timeoutMs', 'contextWindow', 'headroomTokens', 'temperature'].includes(key)) throw new Error(`Unsupported model config field: ${key}`);
    config[key] = value;
  }
  for (const key of ['contextWindow', 'summaryMaxTokens', 'answerMaxTokens', 'timeoutMs', 'headroomTokens']) if (!Number.isSafeInteger(config[key]) || config[key] < (key === 'headroomTokens' ? 0 : 1)) throw new Error(`Invalid ${key}`);
  if (config.temperature !== 0 || typeof config.model !== 'string' || !config.model.trim()) throw new Error('Protocol requires temperature=0 and a model id');
  const effort = config.thinking?.reasoning_effort;
  if (!['default', 'dashscope'].includes(config.requestFormat) || !['enabled', 'disabled'].includes(config.thinking?.type)
    || (effort !== undefined && (config.thinking.type !== 'enabled' || !(config.requestFormat === 'dashscope' ? ['medium'] : ['low', 'high', 'max']).includes(effort)))) throw new Error('Unsupported thinking/requestFormat combination');
  const concurrency = Number(opts['--concurrency'] ?? 8);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32) throw new Error('Concurrency must be 1–32');
  if (command === 'run') {
    if (config.model === 'offline-validation' || !config.apiKeyEnv || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.apiKeyEnv)) throw new Error('Model config requires model and apiKeyEnv');
    const url = new URL(config.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search) throw new Error('baseUrl must not contain credentials or query parameters');
    try { process.loadEnvFile(resolve(opts['--env-file'] ?? join(ROOT, '.env'))); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!process.env[config.apiKeyEnv]?.trim()) throw new Error(`Set ${config.apiKeyEnv} in environment or .env`);
  }
  const adapter = await import(compressor === 'pi' ? './pi-harness/index.mjs' : compressor === 'opencode-v2' ? './opencode-harness/index.mjs' : './harness/index.mjs');
  const tasks = [], selections = [];
  for (const [i, row] of manifest.records.entries()) {
    const prepared = await readCase(datasetDir, row);
    const { prefix } = splitCompactionHistory(prepared);
    const selection = await adapter.inspectHistory({ messages: prefix, tools: prepared.tools, config: harnessConfig(config) });
    assertSimilarTrivialCompressed(prepared, selection);
    assertTrivialBlockCompressed(prepared, selection);
    for (const id of prepared.target.evidence_message_ids) if (!selection.compressedMessageIndexes.includes(prepared.messages.findIndex(m => m.id === id))) throw new Error(`${row.case_id}: target remains outside summary region`);
    if (command === 'run') tasks.push({ id: row.case_id, origin: row.answer_source, config, prepared });
    else selections.push({ case_id: row.case_id, case_sha256: row.case_sha256, compressed_messages: selection.compressedMessageIndexes.length, retained_messages: selection.retainedMessageIndexes.length });
    if ((i + 1) % 60 === 0) console.log(`Validated ${i + 1}/${manifest.cases}`);
  }
  if (command !== 'run') {
    const out = join(outputDir, 'validation'); await mkdir(out, { recursive: true });
    await writeFile(join(out, `${dataset}-${compressor}.json`), JSON.stringify({ dataset, compressor, validated: selections.length, selections }, null, 2) + '\n');
    console.log(`Validated ${selections.length} cases; no model requests, no data modifications.`); return;
  }
  const { complete } = await import('./lib/deepseek.mjs');
  const provenance = compressor === 'dsh' ? { ...adapter.PROVENANCE, package_lock_sha256: sha256(await readFile(join(ROOT, 'harness/package-lock.json'))) } : adapter.PROVENANCE;
  const summary = await executeBatch({ tasks, batchDir, runsDir, complete, compactHistory: adapter.compactHistory, concurrency, provenance });
  console.log(renderBatchSummary(summary));
}
main().catch(error => { console.error(formatError(error)); process.exitCode = 1; });
