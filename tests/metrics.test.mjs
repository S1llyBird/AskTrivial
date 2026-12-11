import test from 'node:test';
import assert from 'node:assert/strict';
import { metricRecord, summarize, targetRetained } from '../lib/metrics.mjs';
import { scoreResponse } from '../lib/case.mjs';
const prepared = { probes: [
  { type: 'recall', scoring: { type: 'fact', accepted_answers: ['red-blue'] } },
  { type: 'use', scoring: { type: 'tool_call', name: 'save', arguments: { selection: ['red-blue'], category: ['OTHER'] } } },
] };
const observation = (type, correct) => type === 'recall'
  ? { answer: correct ? 'red-blue' : 'UNKNOWN', correct }
  : { answer: '', correct, tool_calls: correct ? [{ type: 'function', function: { name: 'save', arguments: '{"selection":"red-blue","category":"OTHER"}' } }] : [] };
const report = (summary, recall, use) => ({ summary, results: ['recall', 'use'].map(type => ({ type, full: observation(type, true), compact: observation(type, type === 'recall' ? recall : use) })) });
test('strict target retention preserves punctuation and does not count other action fields', () => {
  assert.equal(targetRetained(prepared, { summary: 'ＲＥＤ-BLUE' }), true);
  assert.equal(targetRetained(prepared, { summary: 'red blue' }), false);
  assert.equal(targetRetained(prepared, { summary: 'OTHER' }), false);
  assert.equal(targetRetained(prepared, undefined), null);
});
test('pooled D includes all summaries, counts Unicode code points; retained accuracy is conditional', () => {
  const a = metricRecord(prepared, report('red-blue😀', true, false));
  const b = metricRecord(prepared, report('x'.repeat(91), true, true));
  const g = summarize([a, b]);
  assert.equal(g.summary_chars_sum, 100);
  assert.equal(g.D, 100);
  assert.equal(g.retention.accuracy, 0.5);
  assert.equal(g.tasks.recall.Acc_comp.accuracy, 1);
  assert.equal(g.tasks.recall.Acc_retained.accuracy, 1);
  assert.equal(g.tasks.use.Acc_comp.accuracy, 0.5);
  assert.equal(g.tasks.use.Acc_retained.accuracy, 0);
  assert.equal(g.AvgAcc.Acc_comp.accuracy, 0.75);
});
test('missing planned cases suppress final rates and density instead of shrinking denominators', () => {
  const complete = metricRecord(prepared, report('red-blue', true, true));
  const pending = metricRecord(undefined, undefined);
  const g = summarize([complete, pending]);
  assert.equal(g.planned_cases, 2);
  assert.equal(g.retention.accuracy, null);
  assert.equal(g.D, null);
  for (const task of Object.values(g.tasks)) for (const stat of Object.values(task)) assert.equal(stat.accuracy, null);
  assert.equal(g.tasks.recall.Acc_comp.expected_count, 2);
});
test('zero retained subset is undefined, saved score inconsistency is rejected', () => {
  const r = report('nothing', false, false);
  assert.equal(summarize([metricRecord(prepared, r)]).tasks.use.Acc_retained.accuracy, null);
  r.results[0].compact.correct = true;
  assert.throws(() => metricRecord(prepared, r), /Saved score differs/);
});
test('Recall full-answer rule and Use exact structure remain unchanged', () => {
  const scoring = prepared.probes[0].scoring;
  assert.equal(scoreResponse({ content: '**Red-blue.**' }, scoring).correct, true);
  assert.equal(scoreResponse({ content: 'Do not use red-blue.' }, scoring).correct, false);
  const use = prepared.probes[1].scoring;
  const call = observation('use', true).tool_calls[0];
  assert.equal(scoreResponse({ content: '', toolCalls: [call, call] }, use).correct, false);
});
