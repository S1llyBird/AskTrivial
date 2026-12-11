import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { validateHistory, toModelMessages } from '../lib/case.mjs';
import {
  buildPrompt, SUMMARY_TEMPLATE, NUDGE, SessionRecentText, Token,
  splitConversation, formatCheckpoint, SOURCE_COMMIT, SOURCE_MANIFEST_SHA256,
} from './upstream-core.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const fileHash = path => hash(readFileSync(new URL(path, import.meta.url)));
const snapshot = JSON.parse(readFileSync(new URL('./upstream/provenance.json', import.meta.url), 'utf8'));
if (snapshot.commit !== SOURCE_COMMIT || fileHash('./upstream/provenance.json') !== SOURCE_MANIFEST_SHA256) {
  throw new Error('OpenCode generated core and source manifest do not match');
}

export const PROVENANCE = Object.freeze({
  engine: 'opencode-v2',
  repository: snapshot.repository,
  sourceCommit: snapshot.commit,
  sourceReference: `${snapshot.repository}/tree/${snapshot.commit}`,
  protocol: 'source-extracted summary core / controlled replay adapter; not the full OpenCode Effect service',
  source_manifest_sha256: fileHash('./upstream/provenance.json'),
  extracted_core_sha256: fileHash('./upstream-core.mjs'),
  adapter_sha256: fileHash('./index.mjs'),
  selection_host_lock_sha256: fileHash('../harness/package-lock.json'),
  selection_host_sha256: fileHash('../harness/index.mjs'),
  supportedModes: ['matched-boundary', 'opencode-native-tail'],
});

function resolveConfig(config = {}) {
  const resolved = { model: 'deepseek-flash', contextWindow: 1_000_000, maxTokens: 8192,
    headroomTokens: 4096, temperature: 0, mode: 'manual',
    comparisonMode: 'matched-boundary', retainTokens: 15_000 };
  for (const key of [...Object.keys(resolved), 'compactThroughMessage']) {
    if (config[key] !== undefined) resolved[key] = config[key];
  }
  if (!['matched-boundary', 'opencode-native-tail'].includes(resolved.comparisonMode)) {
    throw new TypeError('Unknown OpenCode comparisonMode');
  }
  if (!['manual', 'explicit-region'].includes(resolved.mode)) throw new TypeError('Unsupported compaction mode');
  for (const key of ['maxTokens', 'contextWindow', 'headroomTokens', 'retainTokens']) {
    if (!Number.isSafeInteger(resolved[key]) || resolved[key] < (['headroomTokens', 'retainTokens'].includes(key) ? 0 : 1)) {
      throw new TypeError(`Invalid ${key}`);
    }
  }
  if (typeof resolved.model !== 'string' || !resolved.model.trim()) throw new TypeError('Invalid model');
  if (!Number.isFinite(resolved.temperature) || resolved.temperature < 0 || resolved.temperature > 2) {
    throw new TypeError('Invalid temperature');
  }
  if (resolved.comparisonMode === 'opencode-native-tail' && config.compactThroughMessage !== undefined) {
    throw new TypeError('opencode-native-tail selects its own boundary');
  }
  return resolved;
}

function normalizeInput(input) {
  if (!Array.isArray(input.messages) || input.messages.length < 2) throw new TypeError('At least two messages required');
  if (input.messages.slice(1).some(message => message.role === 'system')) {
    throw new TypeError('Only one leading system message is supported');
  }
  // The experiment excludes source reasoning. Keep this policy explicit even for direct API use.
  const messages = toModelMessages(input.messages);
  validateHistory({ messages: messages.map((message, index) => ({ ...message, id: `source-${index}` })) });
  const tools = structuredClone(input.tools ?? []);
  if (!Array.isArray(tools)) throw new TypeError('tools must be an array');
  for (const tool of tools) {
    if (tool.type !== 'function' || !tool.function?.name || !tool.function.parameters
      || typeof tool.function.parameters !== 'object') throw new TypeError('Malformed function tool');
  }
  return { messages, tools, config: resolveConfig(input.config) };
}

/** Bridge OpenAI history to the text-only SessionMessage subset used by upstream recent-text.ts. */
export function toSessionMessages(messages) {
  const results = new Map(messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id, message]));
  return messages.flatMap((message, index) => {
    const id = `source-${index}`;
    if (message.role === 'tool') return []; // Upstream stores each result inside its assistant tool part.
    if (message.role === 'system') return [{ id, type: 'system', text: message.content }];
    if (message.role === 'user') return [{ id, type: 'user', text: message.content }];
    const content = message.content ? [{ type: 'text', text: message.content }] : [];
    for (const call of message.tool_calls ?? []) {
      const result = results.get(call.id);
      if (!result) throw new Error(`Unanswered tool call: ${call.id}`);
      content.push({ type: 'tool', callID: call.id, name: call.function.name,
        state: { status: 'completed', input: JSON.parse(call.function.arguments),
          content: [{ type: 'text', text: result.content }] } });
    }
    return [{ id, type: 'assistant', content }];
  });
}

function textEstimate(messages, tools = []) {
  return Token.estimate(JSON.stringify({ messages, tools }));
}

async function plan(input) {
  const { messages, tools, config } = normalizeInput(input);
  let selection;
  if (config.comparisonMode === 'matched-boundary') {
    // Reuse the established DSH selector, not its summary prompt or compression engine.
    // This makes the comparison's replaced region and verbatim tail exactly identical.
    const { inspectHistory: inspectDsh } = await import('../harness/index.mjs');
    const matched = await inspectDsh({ messages, tools, config });
    selection = { ...matched, selectionMode: 'matched-dsh-boundary',
      boundaryReference: matched.selectionMode, retainedRepresentation: 'original-role-messages',
      tokenCounter: matched.tokenCounter };
  } else {
    const session = toSessionMessages(messages);
    const split = splitConversation(session, config.retainTokens);
    if (!split) throw new Error('Nothing to compact');
    const start = messages[0].role === 'system' ? 1 : 0;
    const end = split.keepID === undefined ? messages.length : Number(split.keepID.slice('source-'.length));
    if (end <= start) throw new Error('No older exchange to compact');
    selection = { startMessageIndex: start, endMessageIndex: end - 1,
      compressedMessageIndexes: messages.flatMap((_, index) => index >= start && index < end ? [index] : []),
      retainedMessageIndexes: messages.flatMap((_, index) => index < start || index >= end ? [index] : []),
      selectionMode: 'opencode-source-recentStart', retainedRepresentation: 'serialized-recent-context',
      tokenCounter: 'OpenCode Token.estimate; Math.round(text.length / 4); not provider billing tokens',
      estimatedInputTokens: textEstimate(messages, tools) };
  }
  return { messages, tools, config, selection: { ...selection, config,
    comparisonMode: config.comparisonMode,
    summaryInputMessageIndexes: messages.map((_, index) => index),
    summaryInputPolicy: 'whole supplied prefix, including retained tail; future replay suffix is excluded',
    auto: false, precompute: false, toolResultPruner: false,
    overflowPolicy: 'fail without shortening or dropping history in controlled experiments',
    outputBudgetPolicy: 'fixed experiment maxTokens; overrides upstream dynamic output budget' } };
}

export async function inspectHistory(input) {
  const prepared = await plan(input);
  return { ...prepared.selection, provenance: PROVENANCE };
}

function compactionError(message, code = 'OPENCODE_COMPACTION_FAILED') {
  return Object.assign(new Error(message), { name: 'OpenCodeCompactionError', code });
}

export async function compactHistory(input) {
  if (typeof input.complete !== 'function') throw new TypeError('complete callback required; no implicit network access');
  const { messages, tools, config, selection } = await plan(input);
  const prompt = buildPrompt(false);
  const headings = SUMMARY_TEMPLATE.split('\n').filter(line => line.startsWith('##'));
  // This is the upstream acceptance rule: at least one exact heading, not all sections.
  const filled = text => text.split('\n').some(line => headings.includes(line.trim()));
  const prompted = [...structuredClone(messages), { role: 'user', content: prompt }];
  const calls = [];
  let summary;
  for (let attempt = 0; attempt < 2; attempt++) {
    // Upstream's nudge resends the original request + reminder, without the rejected answer.
    const request = { messages: attempt === 0 ? structuredClone(prompted)
      : [...structuredClone(prompted), { role: 'user', content: NUDGE }],
      tools: structuredClone(tools), model: config.model, maxTokens: config.maxTokens,
      temperature: config.temperature, thinking: { type: 'disabled' } };
    const response = await input.complete(request);
    calls.push({ model: response?.model ?? config.model, usage: response?.usage ?? null,
      finishReason: response?.finishReason ?? 'stop', templateNudge: attempt > 0 });
    if (response?.finishReason === 'length') {
      throw compactionError('OpenCode summary reached the output limit; truncated output was rejected.', 'TRUNCATED_RESPONSE');
    }
    if (response?.toolCalls?.length || response?.finishReason === 'tool_calls') {
      throw compactionError('OpenCode compaction returned tool calls instead of a text summary.');
    }
    const text = response?.content ?? '';
    if (typeof text !== 'string') throw compactionError('OpenCode summary is not text');
    if (text.trim() && filled(text)) { summary = text; break; }
    if (attempt === 1) throw compactionError(text.trim()
      ? 'Compaction summary did not match the required template' : 'Compaction produced no summary');
  }
  const compressed = new Set(selection.compressedMessageIndexes);
  const systems = messages.filter((_, index) => !compressed.has(index) && messages[index].role === 'system');
  const tailIndexes = selection.retainedMessageIndexes.filter(index => messages[index].role !== 'system');
  const tail = tailIndexes.map(index => messages[index]);
  const nativeTail = config.comparisonMode === 'opencode-native-tail';
  const recent = nativeTail ? toSessionMessages(messages)
    .filter(message => tailIndexes.includes(Number(message.id.slice('source-'.length))))
    .map(SessionRecentText.messageToText).filter(Boolean).join('\n\n') : '';
  const output = [...systems, { role: 'user', content: formatCheckpoint(summary, recent) },
    ...(nativeTail ? [] : structuredClone(tail))];
  return { messages: output, summary,
    compaction: { ...selection, estimatedTokensBefore: textEstimate(messages, tools),
      estimatedTokensAfter: textEstimate(output, tools),
      calls, config, summaryCalls: calls.length, templateNudges: calls.filter(call => call.templateNudge).length,
      sourceReasoningPolicy: 'excluded',
      recentToolOutputPolicy: nativeTail ? 'upstream truncateToolOutput: first 1250 Unicode code points'
        : 'no truncation; retained messages preserved verbatim',
      protocol: PROVENANCE.protocol },
    provenance: { ...PROVENANCE, inputSha256: hash(JSON.stringify(input.messages)) } };
}
