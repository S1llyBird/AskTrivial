#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname, basename } from 'node:path';
import { readSavedBatchRecords } from '../lib/batch.mjs';
import { buildHeatmaps } from '../lib/heatmaps.mjs';

try {
  const argv = process.argv.slice(2), opts = {}, batchDirs = [];
  if (!argv.length || argv.includes('--help')) {
    console.log('node analysis/export-heatmap-data.mjs --batch-dir outputs/batches/NAME [--batch-dir ...] --runs-dir outputs/runs --out outputs/figures/NAME/data.json [--metric Acc_comp|Acc_full|Acc_retained] [--source all|user|agent|tool]');
  } else {
    if (argv.length % 2) throw new Error('Options require values');
    for (let i = 0; i < argv.length; i += 2) {
      const key = argv[i], value = argv[i + 1];
      if (key === '--batch-dir') { batchDirs.push(resolve(value)); continue; }
      if (!['--runs-dir', '--out', '--metric', '--source'].includes(key) || opts[key]) throw new Error('Invalid or repeated option');
      opts[key] = value;
    }
    if (!batchDirs.length || !opts['--runs-dir'] || !opts['--out'] || new Set(batchDirs).size !== batchDirs.length) throw new Error('Specify distinct --batch-dir values, --runs-dir and --out');
    const batches = [], fingerprints = new Set();
    for (const batchDir of batchDirs) {
      const { state, records } = await readSavedBatchRecords({ batchDir, runsDir: resolve(opts['--runs-dir']) });
      if (state.fingerprint && fingerprints.has(state.fingerprint)) throw new Error('Duplicate experiment fingerprint; do not pool repeated runs');
      if (state.fingerprint) fingerprints.add(state.fingerprint);
      batches.push({ name: basename(batchDir), records });
    }
    const data = buildHeatmaps(batches, { source: opts['--source'], metric: opts['--metric'] });
    const out = resolve(opts['--out']); await mkdir(dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify(data, null, 2) + '\n');
    console.log(`Wrote six ${data.metric} panels from ${data.runs} case runs: ${out}`);
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
