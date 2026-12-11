/** Project frozen OPQ cells and aggregate raw counts with the shared metric rules. */
import { aggregateRecords, summarize, METRIC_VERSION } from './metrics.mjs';

export const AXES = ['o', 'p', 'q'];
export const PAIRS = [['o', 'p'], ['o', 'q'], ['p', 'q']];
export const EDGES = [0, 128000, 256000, 384000, 512000];
export const ACCURACIES = ['Acc_full', 'Acc_comp', 'Acc_retained'];

export function buildHeatmaps(batches, { source = 'all', metric = 'Acc_comp' } = {}) {
  if (!batches.length || !ACCURACIES.includes(metric) || !['all', 'user', 'agent', 'tool'].includes(source)) throw new Error('Invalid heatmap selection');
  const reference = new Map();
  for (const [index, batch] of batches.entries()) {
    if (aggregateRecords(batch.records).status !== 'completed') throw new Error('Heatmaps require complete batches; pending cases must not be dropped');
    const ids = new Set();
    for (const r of batch.records) {
      if (ids.has(r.id)) throw new Error('Duplicate planned case');
      ids.add(r.id);
      if (!Array.isArray(r.cell) || r.cell.length !== 3 || r.cell.some(i => !Number.isInteger(i) || i < 0 || i > 3)
        || r.cell.reduce((a, b) => a + b, 0) > 3) throw new Error(`Invalid frozen OPQ cell: ${r.id}`);
      if (!r.case_sha256) throw new Error('Missing case identity hash');
      const identity = JSON.stringify([r.source, r.cell, r.case_sha256]);
      if (!index) reference.set(r.id, identity);
      else if (reference.get(r.id) !== identity) throw new Error('Pooled batches must contain identical final cases and frozen cells');
    }
    if (ids.size !== reference.size) throw new Error('Pooled planned case sets differ');
  }
  const records = batches.flatMap(b => b.records).filter(r => source === 'all' || r.source === source);
  if (!records.length) throw new Error('No cases for the selected source');
  const panels = [];
  for (const task of ['recall', 'use']) for (const [x, y] of PAIRS) {
    const cells = [];
    for (let iy = 0; iy < 4; iy++) for (let ix = 0; ix < 4; ix++) {
      const rs = records.filter(r => r.cell[AXES.indexOf(x)] === ix && r.cell[AXES.indexOf(y)] === iy);
      const stats = summarize(rs), value = stats.tasks[task][metric];
      cells.push({ ix, iy, feasible: ix + iy <= 3, planned_cases: rs.length,
        retained_count: stats.retention.correct_count, ...value });
    }
    panels.push({ task, x, y, cells });
  }
  return { schema_version: 1, metric_version: METRIC_VERSION, metric, source,
    batches: batches.map(b => b.name), runs: records.length, unique_cases: new Set(records.map(r => r.id)).size,
    edges_tokens: EDGES, panels, summary: summarize(records),
    aggregation: 'Pool case-level numerators and denominators; marginalize the third axis; no full-correct filtering.',
    retention_rule: 'NFKC, lowercase, collapse whitespace, preserve punctuation; complete target answer substring.' };
}
