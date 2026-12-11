/** Shared, offline metric definitions. No model judge or keyword-answer metric. */
import { scoreResponse } from './case.mjs';

export const METRIC_VERSION = 'asktrivial-accuracy-strict-retention-v1';
export const normalizeRetention = value => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
export function targetRetained(prepared, report) {
  const answers = prepared?.probes?.find(p => p.type === 'recall')?.scoring?.accepted_answers;
  if (typeof report?.summary !== 'string' || !report.summary.trim() || !Array.isArray(answers) || !answers.length) return null;
  if (answers.some(a => typeof a !== 'string' || !a.trim())) throw new Error('Invalid accepted_answers');
  const summary = normalizeRetention(report.summary);
  // Target only, not distractor or other action parameters; count at most once.
  return answers.some(a => summary.includes(normalizeRetention(a)));
}

export function metricRecord(prepared, report) {
  const scores = {};
  for (const task of ['recall', 'use']) {
    const scoring = prepared?.probes?.find(p => p.type === task)?.scoring;
    const results = report?.results?.filter(r => r.type === task) ?? [];
    if (results.length > 1) throw new Error(`Duplicate ${task} result`);
    for (const condition of ['full', 'compact']) {
      const observation = results[0]?.[condition];
      let correct = null;
      if (observation && scoring && typeof observation.correct === 'boolean') {
        if (typeof observation.answer !== 'string') throw new Error('Missing saved answer');
        correct = scoreResponse({ content: observation.answer, toolCalls: observation.tool_calls ?? [] }, scoring).correct;
        if (correct !== observation.correct) throw new Error('Saved score differs from current scoring rule');
      }
      scores[`${condition}_${task}`] = correct;
    }
  }
  const retained = targetRetained(prepared, report);
  return { scores, retained, summary_chars: retained === null ? null : [...report.summary].length };
}

export function fraction(values, complete = true) {
  const scored = values.filter(v => typeof v === 'boolean');
  const correct = scored.filter(Boolean).length;
  return { correct_count: correct, scored_count: scored.length, expected_count: values.length,
    missing_count: values.length - scored.length,
    accuracy: complete && values.length > 0 && scored.length === values.length ? correct / values.length : null };
}

export function summarize(records) {
  const n = records.length, known = records.every(r => r.retained !== null);
  const retained = records.filter(r => r.retained === true);
  const chars = records.reduce((s, r) => s + (r.summary_chars ?? 0), 0);
  const result = { planned_cases: n, retention: fraction(records.map(r => r.retained)),
    summary_chars_sum: known ? chars : null,
    summary_chars_mean: known && n ? chars / n : null,
    D: known && chars > 0 ? 10000 * retained.length / chars : null, tasks: {} };
  for (const task of ['recall', 'use']) {
    result.tasks[task] = {
      Acc_full: fraction(records.map(r => r.scores[`full_${task}`])),
      Acc_comp: fraction(records.map(r => r.scores[`compact_${task}`])),
      Acc_retained: fraction(retained.map(r => r.scores[`compact_${task}`]), known),
    };
  }
  result.AvgAcc = {};
  for (const [name, condition] of [['Acc_full', 'full'], ['Acc_comp', 'compact'], ['Acc_retained', 'compact']]) {
    const subset = name === 'Acc_retained' ? retained : records;
    result.AvgAcc[name] = fraction(subset.flatMap(r => ['recall', 'use'].map(t => r.scores[`${condition}_${t}`])), name !== 'Acc_retained' || known);
  }
  return result;
}

export function aggregateRecords(records) {
  return { metric_version: METRIC_VERSION,
    status: records.length && records.every(r => r.retained !== null && Object.values(r.scores).every(v => typeof v === 'boolean')) ? 'completed' : 'partial_or_incomplete',
    denominator_policy: 'fixed planned cases; missing values yield null, never silently dropped or scored false',
    groups: Object.fromEntries(['all', 'user', 'agent', 'tool'].map(source => [source,
      summarize(records.filter(r => source === 'all' || r.source === source))])) };
}

const percent = value => value === null ? '—' : `${(100 * value).toFixed(2)}%`;
export function renderMetrics(summary) {
  const lines = ['# AskTrivial results', '', `Status: ${summary.status}`, '',
    '| Source | N | Recall Acc_full | Recall Acc_comp | Recall Acc_retained | Use Acc_full | Use Acc_comp | Use Acc_retained | Retention | D | Avg Acc_full | Avg Acc_comp | Avg Acc_retained |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'];
  for (const [source, g] of Object.entries(summary.groups)) {
    const cells = ['recall', 'use'].flatMap(t => ['Acc_full', 'Acc_comp', 'Acc_retained'].map(k => percent(g.tasks[t][k].accuracy)));
    lines.push(`| ${source} | ${g.planned_cases} | ${cells.join(' | ')} | ${percent(g.retention.accuracy)} | ${g.D === null ? '—' : g.D.toFixed(4)} | ${['Acc_full', 'Acc_comp', 'Acc_retained'].map(k => percent(g.AvgAcc[k].accuracy)).join(' | ')} |`);
  }
  return lines.concat('', '— = incomplete inputs or zero denominator. Counts and completeness are recorded in JSON.', '').join('\n');
}
