import { createHash } from 'node:crypto';

export const sha256 = value => createHash('sha256').update(value).digest('hex');

export function validateHistory(history) {
  if (!Array.isArray(history.messages) || !history.messages.length) throw new Error('History must contain a nonempty messages array.');
  const ids = new Set();
  const calls = new Set();
  const pending = new Set();
  for (const message of history.messages) {
    if (typeof message.id !== 'string' || !message.id || ids.has(message.id)) throw new Error('Message id is missing or duplicated.');
    ids.add(message.id);
    if (!['system', 'user', 'assistant', 'tool'].includes(message.role)) throw new Error(`Unsupported message role: ${message.role}`);
    if (message.content !== null && typeof message.content !== 'string') throw new Error(`Message ${message.id} supports text content only.`);
    if (pending.size && message.role !== 'tool') throw new Error(`Message ${message.id} interrupts an unfinished tool interaction.`);
    if (message.role === 'tool') {
      if (!pending.delete(message.tool_call_id)) throw new Error(`Message ${message.id} has no matching tool call.`);
    }
    if (message.tool_calls?.length) {
      if (message.role !== 'assistant') throw new Error('Only assistant messages may contain tool_calls.');
      for (const call of message.tool_calls) {
        if (!call.id || calls.has(call.id) || call.type !== 'function' || !call.function?.name) throw new Error('Invalid tool call id or format.');
        if (typeof call.function.arguments !== 'string') throw new Error('Tool call arguments must be a JSON string.');
        JSON.parse(call.function.arguments);
        calls.add(call.id);
        pending.add(call.id);
      }
    }
  }
  if (pending.size) throw new Error('History ends with unfinished tool calls.');
  return history;
}

export function toModelMessages(messages) {
  return messages.map(message => {
    const out = { role: message.role, content: message.content ?? '' };
    if (message.tool_calls?.length) out.tool_calls = structuredClone(message.tool_calls);
    if (message.role === 'tool') out.tool_call_id = message.tool_call_id;
    if (message.name) out.name = message.name;
    return out;
  });
}

export function scoreAnswer(answer, scoring) {
  if (!['fact', 'exact'].includes(scoring.type)) throw new Error('Unsupported text scoring rule');
  const normalize = value => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
  if (scoring.type === 'fact') {
    const clean = value => normalize(value).replace(/^[\s*`"'“”‘’]+|[\s*`"'“”‘’.。!！]+$/g, '');
    const text = clean(answer);
    if (scoring.accepted_answers.some(expected => clean(expected) === text)) {
      return { correct: true, status: 'scored', method: 'unambiguous_fact_match' };
    }
    if (text === 'unknown') return { correct: false, status: 'scored', method: 'explicit_unknown' };
    return { correct: false, status: 'scored', method: 'exact_fact_mismatch' };
  }
  const correct = scoring.accepted_answers.some(expected => normalize(answer) === normalize(expected));
  return { correct, status: 'scored', method: 'exact_normalized' };
}

// A tool proposal is the final observed output. No handler is ever dispatched.
export function scoreResponse(response, scoring) {
  if (scoring.type !== 'tool_call') {
    const textScore = scoreAnswer(response.content, scoring);
    if (response.toolCalls?.length && textScore.correct !== true) {
      return { correct: false, status: 'scored', method: 'recall_tool_call', reason: 'unexpected_tool_call', tool_executed: false };
    }
    return textScore;
  }
  const calls = response.toolCalls ?? [];
  const fail = reason => ({ correct: false, status: 'scored', method: 'tool_call_arguments', reason, tool_executed: false });
  if (calls.length !== 1) return fail(calls.length ? 'unexpected_call_count' : 'no_tool_call');
  const call = calls[0];
  if (call.type !== 'function' || call.function?.name !== scoring.name) return fail('wrong_tool');
  let args;
  try { args = JSON.parse(call.function.arguments); } catch { return fail('invalid_arguments_json'); }
  if (!args || Array.isArray(args) || typeof args !== 'object') return fail('invalid_arguments_object');
  const keys = Object.keys(scoring.arguments);
  if (Object.keys(args).length !== keys.length || keys.some(key => !Object.hasOwn(args, key))) return fail('argument_keys_mismatch');
  const normalize = value => typeof value === 'string' ? value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase() : value;
  if (keys.some(key => !scoring.arguments[key].some(expected => normalize(args[key]) === normalize(expected)))) return fail('wrong_argument_value');
  return { correct: true, status: 'scored', method: 'tool_call_arguments', tool_executed: false };
}
