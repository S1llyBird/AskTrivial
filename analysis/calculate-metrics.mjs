#!/usr/bin/env node
/** Read one planned batch; never scan/mix unrelated runs or drop pending cases. */
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { readSavedBatchSummary } from '../lib/batch.mjs';
import { renderMetrics } from '../lib/metrics.mjs';
const argv = process.argv.slice(2), opts = {};
try {
  if (!argv.length || argv.includes('--help')) {
    console.log('node analysis/calculate-metrics.mjs --batch-dir outputs/batches/NAME --runs-dir outputs/runs --out outputs/metrics/NAME');
  } else {
    if (argv.length % 2) throw new Error('Options require values');
    for (let i = 0; i < argv.length; i += 2) {
      if (!['--batch-dir', '--runs-dir', '--out'].includes(argv[i]) || opts[argv[i]]) throw new Error('Invalid option');
      opts[argv[i]] = argv[i + 1];
    }
    if (!opts['--batch-dir'] || !opts['--runs-dir'] || !opts['--out']) throw new Error('Specify --batch-dir, --runs-dir and --out');
    const batchDir = resolve(opts['--batch-dir']), runsDir = resolve(opts['--runs-dir']);
    const state = JSON.parse(await readFile(join(batchDir, 'state.json'), 'utf8'));
    if (!Array.isArray(state.cases) || !state.cases.length || new Set(state.cases.map(r => r.id)).size !== state.cases.length) throw new Error('Invalid planned batch');
    const runIds = state.cases.map(r => r.run_id).filter(Boolean);
    if (new Set(runIds).size !== runIds.length || runIds.some(id => !/^[A-Za-z0-9_-]+$/.test(id))) throw new Error('Invalid or reused run id');
    if (state.cases.some(r => !['user', 'agent', 'tool'].includes(r.origin))) throw new Error('Invalid source role');
    const summary = await readSavedBatchSummary({ batchDir, runsDir });
    const out = resolve(opts['--out']);
    await mkdir(out, { recursive: true });
    await writeFile(join(out, 'metrics.json'), JSON.stringify(summary, null, 2) + '\n');
    await writeFile(join(out, 'metrics.md'), renderMetrics(summary));
    console.log(renderMetrics(summary));
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
