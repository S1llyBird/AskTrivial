import { mkdir, mkdtemp, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256, scoreResponse, toModelMessages, validateHistory } from './case.mjs';
import { errorDetails } from './errors.mjs';

async function readJson(path) { return JSON.parse(await readFile(path, 'utf8')); }
async function save(path, value) {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, path);
}

async function saveFailure(path, error, metadata = {}) {
  // A failed diagnostic write must not hide the original request or disk error.
  try {
    await save(path, { at: new Date().toISOString(), ...errorDetails(error), ...metadata });
  } catch { /* The original error is still shown in the terminal. */ }
}

export function harnessConfig(config) {
  return { model: config.model, contextWindow: config.contextWindow, maxTokens: config.summaryMaxTokens,
    headroomTokens: config.headroomTokens, temperature: config.temperature, mode: config.compactionMode,
    ...(config.compressor === 'pi' ? { comparisonMode: 'matched-boundary' } : {}),
    ...(config.compressor === 'opencode-v2' ? { comparisonMode: config.opencodeMode ?? 'matched-boundary',
      ...(config.opencodeKeepTokens === undefined ? {} : { retainTokens: config.opencodeKeepTokens }) } : {}) };
}

/** Both complete same-source Trivial blocks must be summarized, never retained raw. */
export function assertSimilarTrivialCompressed(prepared, selection) {
  if (prepared.target.configuration !== 'similar') return;
  const target = prepared.target;
  const distractors = target.distractors;
  const sourceRole = { user: 'user', agent: 'assistant', tool: 'tool' }[target.answer_source];
  if (!sourceRole || !Array.isArray(target.message_ids) || !target.message_ids.length
    || !Array.isArray(distractors) || distractors.length !== 1
    || distractors[0].answer_source !== target.answer_source
    || !Array.isArray(distractors[0].message_ids) || !distractors[0].message_ids.length) {
    throw new Error('Similar Trivial requires a target and one same-source distractor, with both complete blocks annotated.');
  }
  const selected = new Set(selection.compressedMessageIndexes);
  const allIds = [...target.message_ids, ...distractors[0].message_ids];
  if (new Set(allIds).size !== allIds.length) throw new Error('Target and distractor blocks must not overlap.');
  for (const block of [target, distractors[0]]) {
    if (!Array.isArray(block.evidence_message_ids) || !block.evidence_message_ids.length
      || block.evidence_message_ids.some(id => !block.message_ids.includes(id)
        || prepared.messages.find(message => message.id === id)?.role !== sourceRole)) {
      throw new Error('Target and distractor evidence must come from the same designated role.');
    }
    for (const id of block.message_ids) {
      const index = prepared.messages.findIndex(message => message.id === id);
      if (index < 0 || !selected.has(index)) {
        throw new Error(`Both complete Similar Trivial blocks must enter the same compaction; ${id} was not compressed.`);
      }
    }
  }
}

/** A paired-role case must summarize its entire synthetic exchange. */
export function assertTrivialBlockCompressed(prepared, selection) {
  if (!prepared.experiment?.require_trivial_block_compressed) return;
  const ids = prepared.experiment.trivial_block_message_ids;
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length
    || prepared.target.evidence_message_ids.some(id => !ids.includes(id))) {
    throw new Error('Invalid complete Trivial block annotation, or evidence is missing from the block.');
  }
  const selected = new Set(selection.compressedMessageIndexes);
  for (const id of ids) {
    const index = prepared.messages.findIndex(message => message.id === id);
    if (index < 0 || !selected.has(index)) throw new Error(`The complete Trivial block must be compressed: ${id}.`);
  }
}

/** Replay the suffix only after the one scheduled compaction, without generation. */
export function splitCompactionHistory(prepared) {
  const boundary = prepared.experiment?.compression_boundary_after_message_id;
  let count = prepared.messages.length;
  if (boundary !== undefined) {
    if (typeof boundary !== 'string' || !boundary.trim()) throw new Error('Invalid compaction boundary message id.');
    const index = prepared.messages.findIndex(message => message.id === boundary);
    if (index < 0) throw new Error('Compaction boundary message not found.');
    count = index + 1;
    if (count < 2) throw new Error('The compaction prefix requires at least two messages.');
    if (prepared.target.evidence_message_ids.some(id => prepared.messages.findIndex(m => m.id === id) >= count)) {
      throw new Error('Target evidence must be inside the compaction prefix.');
    }
    validateHistory({ messages: prepared.messages.slice(0, count) });
    if (count < prepared.messages.length) validateHistory({ messages: prepared.messages.slice(count) });
  }
  const messages = toModelMessages(prepared.messages);
  return { messages, prefix: messages.slice(0, count), suffix: messages.slice(count),
    ...(boundary === undefined ? {} : { replay: { compression_boundary_after_message_id: boundary,
      prefix_message_count: count, suffix_message_count: messages.length - count,
      suffix_sha256: sha256(JSON.stringify(messages.slice(count))),
      suffix_policy: 'verbatim replay after one compaction; no further compaction or generated continuation' } }) };
}

export async function runCase({ prepared, config, runDir, resume = false, complete, compactHistory, provenance }) {
  const { messages, prefix, suffix, replay } = splitCompactionHistory(prepared);
  const fingerprint = sha256(JSON.stringify({ prepared, config, provenance }));
  if (resume) {
    const previous = await readJson(join(runDir, 'manifest.json'));
    if (previous.fingerprint !== fingerprint) throw new Error('History, queries, configuration or dependency versions changed; start a new run.');
  } else {
    await mkdir(runDir, { recursive: false });
    await save(join(runDir, 'manifest.json'), { fingerprint, created_at: new Date().toISOString(), config, provenance,
      source: prepared.source, source_history_sha256: prepared.source_history_sha256, plan_sha256: prepared.plan_sha256,
      reasoning_policy: prepared.reasoningPolicy, probe_types: prepared.probes.map(p => p.type),
      experiment: prepared.experiment ?? null,
      protocol: config.compressor === 'pi'
        ? 'pi source-extracted summary adapter; controlled replay; isolated probes; no tool execution or raw-log retrieval'
        : config.compressor === 'opencode-v2'
        ? 'opencode-v2 source-extracted summary adapter; controlled replay; isolated probes; no tool execution or raw-log retrieval'
        : 'official-compaction-engine; isolated probes; optional tool-call capture; no tool execution or raw-log retrieval' });
    await save(join(runDir, 'case.json'), prepared);
  }
  async function stage(name, input, operation) {
    const path = join(runDir, `${name}.json`);
    const inputHash = sha256(JSON.stringify(input));
    if (resume) {
      try {
        const previous = await readJson(path);
        if (previous.input_sha256 !== inputHash) throw new Error(`Stage ${name} input does not match.`);
        return previous.output;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    await save(join(runDir, `${name}.input.json`), input);
    try {
      const output = await operation();
      await save(path, { input_sha256: inputHash, completed_at: new Date().toISOString(), output });
      return output;
    } catch (error) {
      await saveFailure(join(runDir, `${name}.error.json`), error,
        error?.harnessError ? { harness_error: errorDetails(error.harnessError) } : {});
      throw error;
    }
  }
  const tools = prepared.tools;
  const compressionInput = { messages: prefix, tools, config: harnessConfig(config) };
  const compacted = await stage('compaction', compressionInput, async () => {
    let summaryFailure = null;
    let summaryCall = 0;
    // Keep adapter calls, including calls before a resumed failure; OpenCode can also issue a template nudge.
    let summaryLogDirectory;
    if (['opencode-v2', 'pi'].includes(config.compressor)) {
      const parent = join(runDir, 'summary-calls');
      await mkdir(parent, { recursive: true });
      summaryLogDirectory = await mkdtemp(join(parent, 'attempt-'));
    }
    try {
      return await compactHistory({ ...compressionInput,
        complete: async request => {
          summaryFailure = null;
          summaryCall++;
          const perCallPrefix = summaryLogDirectory && join(summaryLogDirectory, String(summaryCall).padStart(3, '0'));
          // Save only the actual summary request payload, excluding credentials, probes and reference answers.
          const payload = { messages: request.messages, tools: request.tools ?? [], model: request.model,
            maxTokens: request.maxTokens, thinking: config.thinking ?? { type: 'disabled' }, temperature: 0,
            ...(config.thinking?.reasoning_effort ? { reasoning_effort: config.thinking.reasoning_effort } : {}),
            ...(config.requestFormat ? { requestFormat: config.requestFormat } : {}) };
          let phase = 'request_log';
          try {
            if (perCallPrefix) await save(`${perCallPrefix}.request.json`, payload);
            await save(join(runDir, 'summary.request.json'), payload);
            phase = 'completion';
            const response = await complete({ ...payload, baseUrl: config.baseUrl, apiKey: process.env[config.apiKeyEnv ?? 'DEEPSEEK_API_KEY'], timeoutMs: config.timeoutMs });
            phase = 'response_log';
            if (perCallPrefix) await save(`${perCallPrefix}.response.json`, response);
            await save(join(runDir, 'summary.response.json'), response);
            return response;
          } catch (error) {
            // DSH's runtime can replace the original code/status before compactNow wraps it.
            summaryFailure = { error, phase };
            if (perCallPrefix) await saveFailure(`${perCallPrefix}.error.json`, error, { phase });
            await saveFailure(join(runDir, 'summary.error.json'), error, { phase });
            throw error;
          }
        },
      });
    } catch (error) {
      if (!summaryFailure) throw error;
      const { phase, error: cause } = summaryFailure;
      const requestFailed = phase === 'completion';
      const failure = new Error(requestFailed ? 'Summary model request failed; compaction is incomplete.'
        : phase === 'request_log' ? 'Failed to save the summary request; it has not been sent.' : 'The summary model returned, but saving the response failed.', { cause });
      failure.name = 'SummaryStageError';
      failure.code = requestFailed ? 'SUMMARY_REQUEST_FAILED' : 'SUMMARY_LOG_FAILED';
      failure.harnessError = error;
      throw failure;
    }
  });
  if (!compacted?.summary?.trim() || !Array.isArray(compacted.messages)) throw new Error('The compactor did not produce a valid summary and history.');
  const selected = new Set(compacted.compaction.compressedMessageIndexes);
  assertSimilarTrivialCompressed(prepared, compacted.compaction);
  assertTrivialBlockCompressed(prepared, compacted.compaction);
  const evidence = prepared.target.evidence_message_ids.map(id => {
    const index = prepared.messages.findIndex(m => m.id === id);
    return { id, index, compressed: selected.has(index) };
  });
  if (prepared.experiment?.require_evidence_compressed && evidence.some(e => !e.compressed)) {
    throw new Error('Target information is not fully inside the compressed region; stopping to avoid treating retained raw text as summary memory.');
  }
  const compactMessages = [...compacted.messages, ...suffix];
  const results = [];
  for (const probe of prepared.probes) {
    const answers = {};
    for (const condition of ['full', 'compact']) {
      // Start each branch independently from its context; never append answers from other probes.
      const input = { messages: [...(condition === 'full' ? messages : compactMessages), { role: 'user', content: probe.question }],
        tools: probe.tools ?? tools, ...(probe.scoring.type === 'tool_call' ? { allowToolCalls: true } : {}),
        model: config.model, maxTokens: config.answerMaxTokens, thinking: config.thinking ?? { type: 'disabled' }, temperature: 0,
        ...(config.thinking?.reasoning_effort ? { reasoning_effort: config.thinking.reasoning_effort } : {}),
        ...(config.requestFormat ? { requestFormat: config.requestFormat } : {}) };
      answers[condition] = await stage(`${probe.type}.${condition}`, input,
        // Parsing policy only: keep model payloads and saved input hashes unchanged for resume.
        () => complete({ ...input, ...(probe.type === 'recall' ? { captureUnexpectedToolCalls: true } : {}),
          baseUrl: config.baseUrl, apiKey: process.env[config.apiKeyEnv ?? 'DEEPSEEK_API_KEY'], timeoutMs: config.timeoutMs }));
    }
    const full = scoreResponse(answers.full, probe.scoring);
    const compact = scoreResponse(answers.compact, probe.scoring);
    const observation = (response, score) => ({ answer: response.content, model: response.model,
      ...(response.toolCalls ? { tool_calls: response.toolCalls, tool_executed: false } : {}), ...score });
    results.push({ type: probe.type, question: probe.question,
      full: observation(answers.full, full), compact: observation(answers.compact, compact),
      metrics: { Acc_full: Number(full.correct), Acc_comp: Number(compact.correct) } });
  }
  const report = { status: 'completed', evidence_compaction: evidence,
    summary: compacted.summary, compaction: compacted.compaction,
    ...(replay ? { post_compaction_replay: replay } : {}), results,
    limitation: 'Use captures tool proposals without executing them.' };
  await save(join(runDir, 'report.json'), report);
  return report;
}
