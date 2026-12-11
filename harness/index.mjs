import { Context } from '@deepseek-ai/cordis';
import SessionStore from '@deepseek-ai/dsh-session';
import SessionProjections from '@deepseek-ai/dsh-session-projection';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import LlmRuntime, { LlmAdapter, createMessage, attributionHeaders } from '@deepseek-ai/dsh-llm';
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic';
import { toolPairingBalancedBefore, toolPairingBalancedAfter } from '@deepseek-ai/dsh-compaction';
import { createHash } from 'node:crypto';

export const PROVENANCE = Object.freeze({
  engine: '@deepseek-ai/dsh-compaction-basic',
  npmVersion: '0.2.2-alpha.3',
  sourceReference: 'https://github.com/deepseek-ai/deepseek-harness/tree/8bd073392eef6f54e921a093b95076248eb08cbb',
  sourceReferenceStatus: 'reference-only; npm release is pinned independently by package-lock integrity',
  protocol: 'official-engine/minimal-session-host; not the complete DSH application',
});

function textBlocks(value) {
  if (value == null) return [];
  if (typeof value === 'string') return value.length ? [{ type: 'text', text: value }] : [];
  if (!Array.isArray(value) || value.some(b => !['text', 'reasoning'].includes(b.type) || typeof b.text !== 'string')) {
    throw new TypeError('Demo supports text/reasoning blocks only; unsupported content must be adapted explicitly.');
  }
  return structuredClone(value);
}

function toHarnessMessage(message, index) {
  const role = message.role;
  if (!['system', 'user', 'assistant', 'tool'].includes(role)) throw new TypeError(`Unsupported role at message ${index}: ${role}`);
  const content = textBlocks(message.content);
  if (message.reasoning_content) content.unshift({ type: 'reasoning', text: message.reasoning_content });
  if (message.tool_calls) {
    if (role !== 'assistant' || !Array.isArray(message.tool_calls)) throw new TypeError(`Invalid tool_calls at ${index}`);
    for (const call of message.tool_calls) {
      if (!call.id || !call.function?.name || typeof call.function.arguments !== 'string') throw new TypeError(`Invalid tool call at ${index}`);
      content.push({ type: 'tool-call', id: call.id, name: call.function.name, arguments: call.function.arguments });
    }
  }
  const source = role === 'system' ? { kind: 'system-prompt' }
    : role === 'assistant' ? { kind: 'model', provider: 'imported-dataset', model: 'recorded-history' }
    : role === 'tool' ? { kind: 'tool', callId: message.tool_call_id }
    : { kind: 'user' };
  if (role === 'tool' && !message.tool_call_id) throw new TypeError(`Missing tool_call_id at ${index}`);
  return createMessage({ role, content, source, ...(role === 'tool' ? { toolCallId: message.tool_call_id, ...(message.isError ? { isError: true } : {}) } : {}) });
}

export function toWireMessages(messages) {
  return messages.map(message => {
    const content = message.content.filter(b => b.type === 'text').map(b => b.text).join('');
    const reasoning = message.content.filter(b => b.type === 'reasoning').map(b => b.text).join('');
    const calls = message.content.filter(b => b.type === 'tool-call').map(b => ({ id: b.id, type: 'function', function: { name: b.name, arguments: b.arguments } }));
    return { role: message.role, content, ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(calls.length ? { tool_calls: calls } : {}), ...(message.role === 'tool' ? { tool_call_id: message.toolCallId } : {}) };
  });
}

function normalizeTools(tools) {
  return tools.map(tool => {
    const value = tool.type === 'function' ? tool.function : tool;
    if (!value?.name || !value.parameters || typeof value.parameters !== 'object') throw new TypeError('Malformed tool schema');
    return { name: value.name, description: value.description || '', parameters: structuredClone(value.parameters) };
  });
}

class CompletionBridge extends LlmAdapter {
  constructor(complete, config, calls) { super(); this.complete = complete; this.config = config; this.calls = calls; }
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: this.config.contextWindow }, defaultMaxTokens: this.config.maxTokens };
  }
  async *stream(options) {
    if (typeof this.complete !== 'function') throw new Error('No completion callback supplied; inspection never calls a model.');
    const response = await this.complete({
      messages: toWireMessages(options.messages),
      tools: options.tools?.map(t => ({ type: 'function', function: t })),
      model: options.model, maxTokens: options.maxTokens, signal: options.signal,
      thinking: { type: 'disabled' }, temperature: this.config.temperature,
      headers: attributionHeaders(),
    });
    this.calls.push({ model: response.model || options.model, usage: response.usage || null, finishReason: response.finishReason || 'stop' });
    if (typeof response.content !== 'string' || !response.content.trim()) throw new Error('Completion returned no summary text.');
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: response.content };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: response.content } };
    const usage = response.usage;
    if (usage && Number.isFinite(usage.prompt_tokens) && Number.isFinite(usage.completion_tokens)) {
      const cached = usage.prompt_cache_hit_tokens || 0;
      yield { type: 'usage', usage: { inputTokens: Math.max(0, usage.prompt_tokens - cached), outputTokens: usage.completion_tokens,
        ...(cached ? { cacheReadTokens: cached } : {}), ...(Number.isFinite(usage.total_tokens) ? { totalTokens: usage.total_tokens } : {}) } };
    }
    const reason = response.finishReason === 'length' ? 'max-tokens' : response.finishReason === 'tool_calls' ? 'tool-calls' : 'stop';
    yield { type: 'finish', reason: { kind: reason } };
  }
}

function resolvedConfig(config) {
  const value = { model: 'deepseek-flash', contextWindow: 1_000_000, maxTokens: 2048, retainTokens: 1024,
    headroomTokens: 4096, temperature: 0, mode: 'explicit-region' };
  // Only public compaction settings are echoed into artifacts. Credentials belong
  // in the completion callback closure, never in the recorded configuration.
  for (const key of [...Object.keys(value), 'compactThroughMessage']) {
    if (Object.hasOwn(config, key) && config[key] !== undefined) value[key] = config[key];
  }
  for (const key of ['contextWindow', 'maxTokens', 'retainTokens', 'headroomTokens']) {
    if (!Number.isSafeInteger(value[key]) || value[key] < (key === 'retainTokens' || key === 'headroomTokens' ? 0 : 1)) throw new TypeError(`Invalid ${key}`);
  }
  if (typeof value.model !== 'string' || !value.model.trim()) throw new TypeError('model must be a nonempty string');
  if (!Number.isFinite(value.temperature) || value.temperature < 0 || value.temperature > 2) throw new TypeError('Invalid temperature');
  if (!['explicit-region', 'manual'].includes(value.mode)) throw new TypeError('mode must be explicit-region or manual');
  if (value.mode === 'manual' && value.compactThroughMessage != null) throw new TypeError('manual mode selects its own boundary');
  return value;
}

function validateToolPairs(messages) {
  const pending = new Set();
  const seen = new Set();
  for (const [index, message] of messages.entries()) {
    if (message.role === 'tool') {
      if (!pending.delete(message.tool_call_id)) throw new Error(`Orphan or duplicate tool result at message ${index}`);
    } else {
      if (pending.size) throw new Error(`Unanswered tool calls before message ${index}`);
      for (const call of message.tool_calls || []) {
        if (!call.id || seen.has(call.id)) throw new Error(`Missing or reused tool call id at message ${index}`);
        seen.add(call.id); pending.add(call.id);
      }
    }
  }
  if (pending.size) throw new Error('History ends with unanswered tool calls');
}

async function buildHost({ messages, tools = [], config = {}, complete }) {
  if (!Array.isArray(messages) || messages.length < 2) throw new TypeError('At least two messages required');
  if (messages.slice(1).some(m => m.role === 'system')) throw new TypeError('Demo requires a single leading system message');
  validateToolPairs(messages);
  const resolved = resolvedConfig(config);
  const ctx = new Context();
  try {
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionProjections);
    await ctx.plugin(LlmRuntime);
    await ctx.plugin(TokenMeter);
    const calls = [];
    ctx.llm.registerAdapter(['deepseek'], new CompletionBridge(complete, resolved, calls));
    await ctx.plugin(BasicCompactionEngine, { auto: false, retainTokens: resolved.retainTokens,
      headroomTokens: resolved.headroomTokens, maxTokens: resolved.maxTokens,
      summarizationProvider: 'deepseek', summarizationModel: resolved.model, compactionRetries: 0 });
    if (!ctx.compaction || !ctx.tokenMeter) throw new Error('Official compaction services failed to initialize');
    const session = ctx.sessions.create();
    const events = [];
    ctx.on('session/event', (current, event) => { if (current === session) events.push(event); });
    const normalizedTools = normalizeTools(tools);
    session.append('turn/start', { turn: 0 });
    session.append('request/header', { header: { config: { provider: 'deepseek', model: resolved.model, maxTokens: resolved.maxTokens },
      ...(normalizedTools.length ? { tools: normalizedTools } : {}) }, reason: 'initial' });
    const inputSeqs = [];
    let openStep = null;
    for (const [index, raw] of messages.entries()) {
      if (raw.role !== 'tool' && openStep !== null) {
        session.append('step/end', { turn: 0, step: openStep });
        openStep = null;
      }
      if (raw.role === 'assistant') {
        openStep = index;
        session.append('step/start', { turn: 0, step: openStep });
      }
      const message = toHarnessMessage(raw, index);
      const data = message.role === 'user' ? message : message.role === 'assistant'
        ? { turn: 0, step: index, message, stream: [] }
        : { turn: 0, step: openStep ?? index, message };
      const event = session.append(message.role === 'tool' ? 'tool/result' : `${message.role}/message`, data, { surfaceOp: 'append' });
      inputSeqs.push(event.seq);
    }
    if (openStep !== null) session.append('step/end', { turn: 0, step: openStep });
    session.append('turn/end', { turn: 0, reason: 'completed' });
    // Replayed assistant streams are unavailable in source datasets; [] is import metadata,
    // while original message content and tool calls are preserved on the visible surface.
    const agent = { session, options: { provider: 'deepseek', model: resolved.model },
      runMaintenance: operation => operation(new AbortController().signal) };
    return { ctx, session, agent, inputSeqs, resolved, calls, events, originalMessages: structuredClone(messages) };
  } catch (error) { await ctx.fiber.dispose(); throw error; }
}

function planRegion(host) {
  const { ctx, session, inputSeqs, resolved } = host;
  const measurement = ctx.tokenMeter.measure(session);
  const first = host.originalMessages[0].role === 'system' ? 1 : 0;
  let end = resolved.compactThroughMessage;
  if (end == null) {
    let retained = 0;
    let tail = measurement.nodes.length;
    const retainTarget = resolved.mode === 'manual' ? 0 : resolved.retainTokens;
    for (let i = measurement.nodes.length - 1; i >= first && (retained < retainTarget || (resolved.mode === 'manual' && tail === measurement.nodes.length)); i--) {
      retained += measurement.nodes[i].tokens; tail = i;
    }
    while (tail > first && tail < inputSeqs.length && !toolPairingBalancedBefore(session, inputSeqs[tail])) tail--;
    end = tail - 1;
  }
  if (!Number.isInteger(end) || end < first || end >= inputSeqs.length) throw new Error('No useful balanced prefix fits the requested retained budget');
  if (!toolPairingBalancedBefore(session, inputSeqs[first]) || !toolPairingBalancedAfter(session, inputSeqs[end])) throw new Error('Requested compaction boundary splits a tool call/result pair');
  return { startMessageIndex: first, endMessageIndex: end, sourceStartSeq: inputSeqs[first], sourceEndSeq: inputSeqs[end],
    compressedMessageIndexes: inputSeqs.map((_, i) => i).filter(i => i >= first && i <= end),
    retainedMessageIndexes: inputSeqs.map((_, i) => i).filter(i => i < first || i > end),
    estimatedInputTokens: measurement.totalTokens,
    estimatedRetainedTailTokens: measurement.nodes.slice(end + 1).reduce((sum, n) => sum + n.tokens, 0),
    tokenCounter: 'official dsh-token-meter heuristic; not an exact DeepSeek tokenizer',
    selectionMode: resolved.mode === 'manual' ? 'official-compactNow-preview' : 'explicit-region-adapter',
    ...(resolved.mode === 'manual' ? { retainTokensIgnoredByManual: true } : {}),
  };
}

export async function inspectHistory(input) {
  const host = await buildHost({ ...input, complete: undefined });
  try { return { ...planRegion(host), config: host.resolved, provenance: PROVENANCE }; }
  finally { await host.ctx.fiber.dispose(); }
}

export async function compactHistory(input) {
  if (typeof input.complete !== 'function') throw new TypeError('complete callback required; no implicit network access exists');
  const host = await buildHost(input);
  try {
    const before = host.ctx.tokenMeter.measure(host.session).totalTokens;
    let result;
    let plan;
    if (host.resolved.mode === 'manual') {
      result = await host.ctx.compaction.compactNow(host.agent, new AbortController().signal);
      if (!result) throw new Error('Official manual compaction found no useful range');
      const selected = new Set(result.shadowedSeqs);
      const compressedMessageIndexes = host.inputSeqs.flatMap((seq, i) => selected.has(seq) ? [i] : []);
      plan = { selectionMode: 'official-compactNow', compressedMessageIndexes,
        retainedMessageIndexes: host.inputSeqs.flatMap((seq, i) => selected.has(seq) ? [] : [i]),
        retainTokensIgnoredByManual: true };
    } else {
      plan = planRegion(host);
      host.session.append('turn/start', { turn: 1 });
      result = await host.ctx.compaction.compactRegion(plan.sourceStartSeq, plan.sourceEndSeq, host.agent, new AbortController().signal);
      host.session.append('turn/end', { turn: 1, reason: 'completed' });
    }
    const messages = toWireMessages(host.session.deriveMessages());
    const summary = result.summary.filter(b => b.type === 'text').map(b => b.text).join('');
    return { messages, summary, compaction: { ...plan, ...result,
      estimatedTokensBefore: before, estimatedTokensAfter: host.ctx.tokenMeter.measure(host.session).totalTokens,
      calls: host.calls, config: host.resolved, toolResultPruner: false },
      provenance: { ...PROVENANCE, inputSha256: createHash('sha256').update(JSON.stringify(input.messages)).digest('hex') } };
  } finally { await host.ctx.fiber.dispose(); }
}
