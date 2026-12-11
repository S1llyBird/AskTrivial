import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHeatmaps } from '../lib/heatmaps.mjs';
const record = (id, cell, correct, retained = true) => ({ id, cell, case_sha256: id, source: 'user',
  scores: { full_recall: true, full_use: true, compact_recall: correct, compact_use: correct }, retained, summary_chars: 100 });
const rows = [record('a', [0, 0, 0], true), record('b', [0, 0, 1], false), record('c', [0, 0, 1], false, false)];
const cell = (data, x, y) => data.panels.find(p => p.task === 'recall' && p.x === x && p.y === y).cells.find(c => c.ix === 0 && c.iy === 0);
test('marginalized panels pool counts rather than averaging 3D cell rates', () => {
  const data = buildHeatmaps([{ name: 'one', records: rows }]);
  assert.equal(data.panels.length, 6);
  assert.equal(cell(data, 'o', 'p').accuracy, 1/3);
  assert.equal(cell(data, 'o', 'q').accuracy, 1);
  for (const panel of data.panels) assert.equal(panel.cells.reduce((s,c) => s+c.planned_cases, 0), 3);
});
test('retained heatmaps use the conditional denominator and leave empty subsets undefined', () => {
  const data = buildHeatmaps([{ name: 'one', records: rows }], { metric: 'Acc_retained' });
  assert.equal(cell(data, 'o', 'p').accuracy, 1/2);
  assert.equal(cell(data, 'o', 'p').expected_count, 2);
  const empty = buildHeatmaps([{ name: 'one', records: [record('a', [0, 0, 0], false, false)] }], { metric: 'Acc_retained' });
  assert.equal(cell(empty, 'o', 'p').accuracy, null);
});
test('pooling requires identical final cases and preserves independent model observations', () => {
  const second = rows.map(r => ({ ...r, scores: { ...r.scores, compact_recall: true } }));
  const data = buildHeatmaps([{ name: 'one', records: rows }, { name: 'two', records: second }]);
  assert.equal(data.runs, 6);
  assert.equal(cell(data, 'o', 'p').accuracy, 4/6);
  assert.throws(() => buildHeatmaps([{ name: 'one', records: rows }, { name: 'two', records: rows.slice(1) }]), /sets differ/);
  assert.throws(() => buildHeatmaps([{ name: 'one', records: rows }, { name: 'two', records: rows.map(r => ({ ...r, case_sha256: 'changed' })) }]), /identical/);
});
test('incomplete, invalid and duplicate cases are rejected instead of silently dropped', () => {
  assert.throws(() => buildHeatmaps([{ name: 'one', records: [{ ...rows[0], retained: null }] }]), /complete batches/);
  assert.throws(() => buildHeatmaps([{ name: 'one', records: [{ ...rows[0], cell: [3, 3, 0] }] }]), /Invalid frozen/);
  assert.throws(() => buildHeatmaps([{ name: 'one', records: [rows[0], rows[0]] }]), /Duplicate/);
});
