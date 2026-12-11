import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { validateHistory, toModelMessages } from '../lib/case.mjs';
import { SOURCE_COMMIT, SOURCE_MANIFEST_SHA256, SUMMARIZATION_SYSTEM_PROMPT, SUMMARIZATION_PROMPT,
  COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX, serializeConversation, createFileOps,
  extractFileOpsFromMessage, computeFileLists, formatFileOperations, sliceHead, TOOL_RESULT_MAX_CHARS,
  getSummarizationFailure } from './upstream-core.mjs';
const hash = data => createHash('sha256').update(data).digest('hex');
const fileHash = path => hash(readFileSync(new URL(path, import.meta.url)));
const snapshot = JSON.parse(readFileSync(new URL('./upstream/provenance.json', import.meta.url), 'utf8'));
if (snapshot.commit !== SOURCE_COMMIT || fileHash('./upstream/provenance.json') !== SOURCE_MANIFEST_SHA256) throw new Error('Pi generated core and manifest do not match');
export const PROVENANCE = Object.freeze({
  engine: 'pi', repository: snapshot.repository, sourceCommit: snapshot.commit, sourceVersion: snapshot.source_version,
  sourceReference: `${snapshot.repository}/tree/${snapshot.commit}`,
  protocol: 'Pi source-extracted single-summary core / matched-boundary adapter; not the full Pi runtime',
  source_manifest_sha256: fileHash('./upstream/provenance.json'), extracted_core_sha256: fileHash('./upstream-core.mjs'),
  adapter_sha256: fileHash('./index.mjs'), selection_host_lock_sha256: fileHash('../harness/package-lock.json'),
  selection_host_sha256: fileHash('../harness/index.mjs'), supportedModes: ['matched-boundary'],
});
function resolveConfig(config = {}) {
  const resolved = { model: 'deepseek-flash', contextWindow: 1_000_000, maxTokens: 8192,
    headroomTokens: 4096, temperature: 0, mode: 'manual', comparisonMode: 'matched-boundary' };
  for (const key of [...Object.keys(resolved), 'compactThroughMessage']) if (config[key] !== undefined) resolved[key] = config[key];
  if (resolved.comparisonMode !== 'matched-boundary') throw new TypeError('Pi supports matched-boundary only');
  if (!['manual', 'explicit-region'].includes(resolved.mode)) throw new TypeError('Unsupported compaction mode');
  for (const key of ['maxTokens', 'contextWindow', 'headroomTokens']) {
    if (!Number.isSafeInteger(resolved[key]) || resolved[key] < (key === 'headroomTokens' ? 0 : 1)) throw new TypeError(`Invalid ${key}`);
  }
  if (typeof resolved.model !== 'string' || !resolved.model.trim()) throw new TypeError('Invalid model');
  if (!Number.isFinite(resolved.temperature) || resolved.temperature < 0 || resolved.temperature > 2) throw new TypeError('Invalid temperature');
  return resolved;
}
/** Text-only OpenAI -> Pi message bridge. Original thinking is excluded by toModelMessages. */
export function toPiMessages(messages) {
  const callNames = new Map(messages.flatMap(message => (message.tool_calls ?? []).map(call => [call.id, call.function.name])));
  return messages.filter(message => message.role !== 'system').map(message => {
    if (message.role === 'user') return { role: 'user', content: message.content };
    if (message.role === 'tool') return { role: 'toolResult', toolCallId: message.tool_call_id,
      toolName: callNames.get(message.tool_call_id), content: [{ type: 'text', text: message.content }] };
    return { role: 'assistant', content: [
      ...(message.content ? [{ type: 'text', text: message.content }] : []),
      ...(message.tool_calls ?? []).map(call => ({ type: 'toolCall', id: call.id, name: call.function.name,
        arguments: JSON.parse(call.function.arguments) })),
    ] };
  });
}
async function plan(input) {
  if (!Array.isArray(input.messages) || input.messages.length < 2) throw new TypeError('At least two messages required');
  if (input.messages.slice(1).some(message => message.role === 'system')) throw new TypeError('Only one leading system message supported');
  const messages = toModelMessages(input.messages);
  validateHistory({ messages: messages.map((message, index) => ({ ...message, id: `source-${index}` })) });
  const tools = structuredClone(input.tools ?? []);
  if (!Array.isArray(tools)) throw new TypeError('tools must be an array');
  const config = resolveConfig(input.config);
  const { inspectHistory: inspectDsh } = await import('../harness/index.mjs');
  const matched = await inspectDsh({ messages, tools, config });
  const summaryInputMessageIndexes = matched.compressedMessageIndexes.filter(index => messages[index].role !== 'system');
  const summaryMessages = summaryInputMessageIndexes.map(index => messages[index]);
  const piMessages = toPiMessages(summaryMessages);
  const conversation = serializeConversation(piMessages);
  const toolResultTruncations = summaryInputMessageIndexes.filter(index => messages[index].role === 'tool').map(messageIndex => {
    const text = messages[messageIndex].content, keptChars = sliceHead(text, TOOL_RESULT_MAX_CHARS).length;
    return { messageIndex, originalChars: text.length, keptChars, truncatedChars: text.length - keptChars,
      unit: 'UTF-16 code units; surrogate pairs preserved' };
  });
  return { messages, tools, config, piMessages, conversation, selection: { ...matched, config,
    selectionMode: 'matched-dsh-boundary', boundaryReference: matched.selectionMode,
    comparisonMode: 'matched-boundary', retainedRepresentation: 'original-role-messages', summaryInputMessageIndexes,
    summaryInputPolicy: 'replaced region only; source system, retained tail and future replay suffix excluded',
    toolResultTruncations, toolResultPolicy: 'Pi source serializer; first 2000 UTF-16 code units per tool result; surrogate-safe',
    sourceReasoningPolicy: 'excluded', auto: false, precompute: false, toolResultPruner: false,
    splitTurnPolicy: 'disabled for controlled one-call summary; matched region summarized together',
    previousSummaryPolicy: 'single-compaction experiment; no prior summary',
    outputBudgetPolicy: 'fixed experiment maxTokens; overrides Pi model-dependent native output budget' } };
}
export async function inspectHistory(input) { const p = await plan(input); return { ...p.selection, provenance: PROVENANCE }; }
function failure(message, code = 'PI_COMPACTION_FAILED') { return Object.assign(new Error(message), { name: 'PiCompactionError', code }); }
export async function compactHistory(input) {
  if (typeof input.complete !== 'function') throw new TypeError('complete callback required; no implicit network access');
  const { messages, tools, config, piMessages, conversation, selection } = await plan(input);
  const request = { messages: [{ role: 'system', content: SUMMARIZATION_SYSTEM_PROMPT },
    { role: 'user', content: `<conversation>\n${conversation}\n</conversation>\n\n${SUMMARIZATION_PROMPT}` }],
    tools: [], model: config.model, maxTokens: config.maxTokens, temperature: config.temperature, thinking: { type: 'disabled' } };
  const response = await input.complete(request);
  if (response?.finishReason === 'length' || response?.stopReason === 'length') throw failure('Pi summary reached output limit; truncated output rejected.', 'TRUNCATED_RESPONSE');
  const reason = response?.stopReason ?? response?.finishReason ?? 'stop';
  const upstreamFailure = getSummarizationFailure({ stopReason: reason, errorMessage: response?.errorMessage }, 'Pi summarization');
  if (upstreamFailure) throw failure(upstreamFailure);
  if (reason === 'aborted' || reason === 'content_filter') throw failure(`Pi summary stopped: ${reason}`);
  if (response?.toolCalls?.length || reason === 'tool_calls') throw failure('Pi summary attempted to call a tool');
  if (typeof response?.content !== 'string' || !response.content.trim()) throw failure('Pi summary is empty or not text');
  const fileOps = createFileOps();
  for (const message of piMessages) extractFileOpsFromMessage(message, fileOps);
  const { readFiles, modifiedFiles } = computeFileLists(fileOps);
  const summary = response.content + formatFileOperations(readFiles, modifiedFiles);
  const compressed = new Set(selection.compressedMessageIndexes);
  const systems = messages.filter((message, index) => message.role === 'system' && !compressed.has(index));
  const tail = selection.retainedMessageIndexes.filter(index => messages[index].role !== 'system').map(index => messages[index]);
  const output = [...systems, { role: 'user', content: COMPACTION_SUMMARY_PREFIX + summary + COMPACTION_SUMMARY_SUFFIX }, ...structuredClone(tail)];
  const estimate = ms => Math.ceil(JSON.stringify({ messages: ms, tools }).length / 4);
  return { messages: output, summary, compaction: { ...selection, summaryCalls: 1,
    calls: [{ model: response.model ?? config.model, usage: response.usage ?? null, finishReason: reason }],
    readFiles, modifiedFiles, estimatedTokensBefore: estimate(messages), estimatedTokensAfter: estimate(output),
    outputTokenCounter: 'ceil(JSON text length / 4); diagnostic only, not provider billing tokens', protocol: PROVENANCE.protocol },
    provenance: { ...PROVENANCE, inputSha256: hash(JSON.stringify(input.messages)) } };
}
