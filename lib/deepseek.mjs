const ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const NETWORK_DIAGNOSTICS = new Map([
  ['UND_ERR_CONNECT_TIMEOUT', 'Connection establishment timed out'],
  ['UND_ERR_HEADERS_TIMEOUT', 'Timed out waiting for response headers'],
  ['UND_ERR_BODY_TIMEOUT', 'Timed out waiting for response data'],
  ['UND_ERR_SOCKET', 'Network connection interrupted'],
  ['ETIMEDOUT', 'Network connection timed out'],
  ['ECONNRESET', 'Network connection reset'],
  ['ECONNREFUSED', 'Connection refused'],
  ['ENOTFOUND', 'DNS resolution failed'],
  ['EAI_AGAIN', 'Temporary DNS resolution failure'],
  ['EHOSTUNREACH', 'Destination host unreachable'],
  ['ENETUNREACH', 'Destination network unreachable'],
  ['CERT_HAS_EXPIRED', 'TLS certificate has expired'],
  ['DEPTH_ZERO_SELF_SIGNED_CERT', 'Untrusted self-signed TLS certificate'],
  ['SELF_SIGNED_CERT_IN_CHAIN', 'TLS certificate chain contains an untrusted self-signed certificate'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'TLS certificate signature verification failed'],
  ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'Unable to verify the TLS certificate issuer'],
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'TLS certificate does not match the destination hostname'],
]);

// Read data properties only: diagnostics must not invoke getters or retain arbitrary text.
function ownValue(value, key) {
  try { return Object.getOwnPropertyDescriptor(value, key)?.value; } catch { return undefined; }
}

function networkCodeFrom(error) {
  const queue = [];
  const seen = new Set();
  const enqueue = (value, depth) => {
    if (value === null || typeof value !== 'object' || depth > 6
      || queue.length >= 16 || seen.has(value)) return;
    seen.add(value);
    queue.push({ value, depth });
  };
  enqueue(error, 0);
  for (let index = 0; index < queue.length; index++) {
    const { value, depth } = queue[index];
    const code = ownValue(value, 'code');
    if (typeof code === 'string' && NETWORK_DIAGNOSTICS.has(code)) return code;
    enqueue(ownValue(value, 'cause'), depth + 1);
    const errors = ownValue(value, 'errors');
    // AggregateError stores its children in an array; do not enumerate arbitrary objects.
    let isArray = false;
    try { isArray = Array.isArray(errors); } catch { /* A revoked proxy is not diagnostic data. */ }
    if (isArray) {
      const length = ownValue(errors, 'length');
      const count = Number.isSafeInteger(length) && length >= 0 ? Math.min(length, 8) : 0;
      for (let child = 0; child < count; child++) enqueue(ownValue(errors, String(child)), depth + 1);
    }
  }
  return undefined;
}

function fail(code, message, status) {
  const error = new Error(message);
  error.name = 'DeepSeekClientError';
  error.code = code;
  if (status !== undefined) error.status = status;
  return error;
}

// A nonstandard 550 needs the provider's explanation. Keep only bounded,
// sanitized JSON error fields, never response headers or raw/HTML bodies.
async function explain550(response, apiKey) {
  try {
    const raw = await response.json();
    const detail = raw?.error;
    const fields = [detail?.code, detail?.type, detail?.message, raw?.message]
      .filter(value => typeof value === 'string' || typeof value === 'number');
    let text = fields.join('; ');
    const secrets = [apiKey, ...Object.entries(process.env)
      .filter(([name]) => /KEY|TOKEN|SECRET/i.test(name)).map(([, value]) => value)]
      .filter(Boolean).sort((a, b) => b.length - a.length);
    for (const secret of secrets) text = text.split(secret).join('[REDACTED]');
    return text.replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]')
      .replace(/\b(?:sk-|hf_)[A-Za-z0-9_-]+/g, '[REDACTED]')
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 600);
  } catch { return ''; }
}

// Honor a bounded server retry hint without exposing response headers in logs.
function retryAfterMs(response) {
  let value;
  try { value = response?.headers?.get?.('retry-after'); } catch { return undefined; }
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    return Number.isFinite(seconds) ? Math.min(120000, Math.max(0, Math.ceil(seconds * 1000))) : undefined;
  }
  const timestamp = Date.parse(text);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.min(120000, Math.max(0, timestamp - Date.now()));
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

/** Keep API fields only. Source reasoning and annotations remain in the saved history. */
export function toApiMessages(historyMessages) {
  if (!Array.isArray(historyMessages) || historyMessages.length === 0) {
    throw fail('INVALID_MESSAGES', 'History messages must be a nonempty array.');
  }
  const pending = new Set();
  const seenCalls = new Set();
  const messages = historyMessages.map(message => {
    if (!isObject(message) || !ROLES.has(message.role)) {
      throw fail('INVALID_MESSAGES', 'History contains an unsupported message role.');
    }
    if (pending.size > 0 && message.role !== 'tool') {
      throw fail('INVALID_MESSAGES', 'Tool calls in the history have not received all results.');
    }
    const output = { role: message.role };
    if (message.tool_calls !== undefined && message.tool_calls !== null) {
      if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) {
        throw fail('INVALID_MESSAGES', 'Tool calls must be an array in an assistant message.');
      }
      if (message.tool_calls.length > 0) {
        output.tool_calls = message.tool_calls.map(call => {
          if (!isObject(call) || !nonempty(call.id) || call.type !== 'function'
            || !isObject(call.function) || !nonempty(call.function.name)
            || typeof call.function.arguments !== 'string' || seenCalls.has(call.id)) {
            throw fail('INVALID_MESSAGES', 'Invalid tool call format or id in history.');
          }
          pending.add(call.id);
          seenCalls.add(call.id);
          return {
            id: call.id,
            type: 'function',
            function: { name: call.function.name, arguments: call.function.arguments },
          };
        });
      }
    }
    if (typeof message.content === 'string') {
      output.content = message.content;
    } else if (message.content === null && output.tool_calls?.length > 0) {
      // A text-free assistant tool call is a valid API message; preserve null exactly.
      output.content = null;
    } else {
      throw fail('INVALID_MESSAGES', 'Only text messages and assistant tool calls with null content are supported.');
    }
    if (message.role === 'tool') {
      if (!nonempty(message.tool_call_id) || !pending.has(message.tool_call_id)) {
        throw fail('INVALID_MESSAGES', 'Tool result has no matching call id.');
      }
      output.tool_call_id = message.tool_call_id;
      pending.delete(message.tool_call_id);
    } else if (message.tool_call_id !== undefined && message.tool_call_id !== null) {
      throw fail('INVALID_MESSAGES', 'A non-tool message contains a tool result id.');
    }
    if (message.name !== undefined && message.name !== null) {
      if (!nonempty(message.name)) throw fail('INVALID_MESSAGES', 'Invalid message name.');
      output.name = message.name;
    }
    return output;
  });
  if (pending.size > 0) throw fail('INVALID_MESSAGES', 'History ends with unfinished tool calls.');
  return messages;
}

function endpoint(baseUrl) {
  let url;
  try { url = new URL(baseUrl); } catch { throw fail('INVALID_CONFIG', 'Invalid DeepSeek API URL.'); }
  const privateHttpEndpoint = url.protocol === 'http:' && url.hostname === '10.19.129.90';
  if ((!privateHttpEndpoint && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw fail('INVALID_CONFIG', 'API URLs must use HTTPS, except for the designated internal compatibility endpoint; credentials, queries and fragments are not allowed.');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/chat/completions`;
  return url.toString();
}

function normalizeTools(tools) {
  if (tools === undefined || tools === null) return undefined;
  if (!Array.isArray(tools)) throw fail('INVALID_CONFIG', 'Tool definitions must be an array.');
  if (tools.length === 0) return undefined;
  const names = new Set();
  const output = tools.map(tool => {
    if (!isObject(tool) || tool.type !== 'function' || !isObject(tool.function)
      || !nonempty(tool.function.name) || names.has(tool.function.name)) {
      throw fail('INVALID_CONFIG', 'Invalid tool definition format or name.');
    }
    names.add(tool.function.name);
    const definition = { name: tool.function.name };
    if (tool.function.description !== undefined) {
      if (typeof tool.function.description !== 'string') throw fail('INVALID_CONFIG', 'Tool descriptions must be strings.');
      definition.description = tool.function.description;
    }
    if (tool.function.parameters !== undefined) {
      if (!isObject(tool.function.parameters)) throw fail('INVALID_CONFIG', 'Tool parameter schemas must be objects.');
      definition.parameters = tool.function.parameters;
    }
    if (tool.function.strict !== undefined) {
      if (typeof tool.function.strict !== 'boolean') throw fail('INVALID_CONFIG', 'The tool strict setting must be a boolean.');
      definition.strict = tool.function.strict;
    }
    return { type: 'function', function: definition };
  });
  try { return JSON.parse(JSON.stringify(output)); } catch {
    throw fail('INVALID_CONFIG', 'Tool definitions must be JSON serializable.');
  }
}

function parseResponse(raw, allowToolCalls = false, captureUnexpectedToolCalls = false) {
  if (!isObject(raw) || !Array.isArray(raw.choices) || raw.choices.length !== 1
    || !isObject(raw.choices[0]) || !nonempty(raw.model)) {
    throw fail('INVALID_RESPONSE', 'Invalid DeepSeek response format.');
  }
  const choice = raw.choices[0];
  const message = choice.message;
  if (!isObject(message) || message.role !== 'assistant') {
    throw fail('INVALID_RESPONSE', 'DeepSeek response is missing a valid assistant message.');
  }
  if (choice.finish_reason === 'length') {
    throw fail('TRUNCATED_RESPONSE', 'DeepSeek output reached the length limit; truncated output was not recorded as successful.');
  }
  const calls = message.tool_calls ?? [];
  const captureToolCalls = allowToolCalls || captureUnexpectedToolCalls;
  if (message.tool_calls !== undefined && message.tool_calls !== null) {
    if (!Array.isArray(calls)) {
      throw fail('INVALID_RESPONSE', 'Invalid DeepSeek tool call response structure.');
    }
    if (!captureToolCalls && calls.length > 0) {
      throw fail('UNEXPECTED_TOOL_CALL', 'DeepSeek returned tool calls; the benchmark does not execute tools.');
    }
  }
  if (calls.some(c => !isObject(c) || !nonempty(c.id) || c.type !== 'function'
    || !isObject(c.function) || !nonempty(c.function.name) || typeof c.function.arguments !== 'string')
    || new Set(calls.map(c => c.id)).size !== calls.length) {
    throw fail('INVALID_RESPONSE', 'Invalid DeepSeek tool call response structure.');
  }
  if (choice.finish_reason !== (calls.length ? 'tool_calls' : 'stop')) {
    throw fail('INVALID_RESPONSE', 'DeepSeek did not finish the response normally.');
  }
  if (!calls.length && !nonempty(message.content)) throw fail('INVALID_RESPONSE', 'DeepSeek returned an empty response.');
  if (calls.length && message.content != null && typeof message.content !== 'string') throw fail('INVALID_RESPONSE', 'Invalid tool call text format.');
  if (message.reasoning_content !== undefined && message.reasoning_content !== null
    && typeof message.reasoning_content !== 'string') {
    throw fail('INVALID_RESPONSE', 'Invalid DeepSeek reasoning field format.');
  }
  if (raw.usage !== undefined && raw.usage !== null && !isObject(raw.usage)) {
    throw fail('INVALID_RESPONSE', 'Invalid DeepSeek token usage format.');
  }
  for (const field of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
    if (raw.usage?.[field] !== undefined && (!Number.isSafeInteger(raw.usage[field]) || raw.usage[field] < 0)) {
      throw fail('INVALID_RESPONSE', 'Invalid DeepSeek token usage format.');
    }
  }
  return {
    content: message.content ?? '',
    ...(captureToolCalls ? { toolCalls: calls } : {}),
    reasoning: message.reasoning_content ?? null,
    usage: raw.usage ?? null,
    model: raw.model,
    finishReason: choice.finish_reason,
    raw,
  };
}

/** One transport attempt. No redirects, tool execution, key files, or raw error logging. */
async function completeOnce({
  messages,
  tools,
  model = 'deepseek-flash',
  baseUrl = 'https://api.deepseek.com',
  apiKey = process.env.DEEPSEEK_API_KEY,
  maxTokens = 1024,
  timeoutMs = 120000,
  fetchImpl = globalThis.fetch,
  allowToolCalls = false,
  captureUnexpectedToolCalls = false,
  thinking = { type: 'disabled' },
  reasoning_effort,
  requestFormat = 'default',
} = {}) {
  if (!nonempty(apiKey) || /[\r\n]/.test(apiKey)) throw fail('API_KEY_MISSING', 'Provide a valid API key through the configured environment variable.');
  if (!nonempty(model) || !Number.isSafeInteger(maxTokens) || maxTokens <= 0
    || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647
    || typeof fetchImpl !== 'function' || typeof captureUnexpectedToolCalls !== 'boolean' || !isObject(thinking)
    || !['disabled', 'enabled'].includes(thinking.type)
    || (reasoning_effort !== undefined && !(requestFormat === 'dashscope' ? ['medium'] : ['low', 'high', 'max']).includes(reasoning_effort))
    || !['default', 'dashscope'].includes(requestFormat)
    || (requestFormat === 'dashscope' && reasoning_effort !== undefined && thinking.type !== 'enabled')) {
    throw fail('INVALID_CONFIG', 'Invalid model, output limit or timeout configuration.');
  }
  const url = endpoint(baseUrl);
  const body = {
    model,
    messages: toApiMessages(messages),
    stream: false,
    temperature: 0,
    max_tokens: maxTokens,
  };
  if (requestFormat === 'dashscope') body.enable_thinking = thinking.type === 'enabled';
  else body.thinking = { type: thinking.type };
  if (reasoning_effort !== undefined) body.reasoning_effort = reasoning_effort;
  const apiTools = normalizeTools(tools);
  if (typeof allowToolCalls !== 'boolean' || (allowToolCalls && !apiTools)) throw fail('INVALID_CONFIG', 'Capturing tool calls requires explicit enablement and tool definitions.');
  if (apiTools) { body.tools = apiTools; body.tool_choice = allowToolCalls ? 'auto' : 'none'; }
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(fail('TIMEOUT', 'DeepSeek request timed out; no automatic retry.'));
    }, timeoutMs);
  });
  const request = (async () => {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (error) {
      if (controller.signal.aborted) throw fail('TIMEOUT', 'DeepSeek request timed out; no automatic retry.');
      const networkCode = networkCodeFrom(error);
      const detail = networkCode ? ` (${networkCode}: ${NETWORK_DIAGNOSTICS.get(networkCode)})` : '';
      const failure = fail('NETWORK_ERROR', `DeepSeek network request failed${detail}; no automatic retry.`);
      if (networkCode) failure.networkCode = networkCode;
      throw failure;
    }
    if (!response || !Number.isInteger(response.status) || response.status < 100 || response.status > 599) {
      throw fail('INVALID_RESPONSE', 'Invalid DeepSeek HTTP response.');
    }
    if (!response.ok) {
      // Gateway retry bodies remain discarded; diagnose nonstandard 550 safely.
      const retryDelay = retryAfterMs(response);
      const explanation = response.status === 550 ? await explain550(response, apiKey) : '';
      try { await response.body?.cancel(); } catch { /* Preserve the HTTP error. */ }
      const failure = fail('HTTP_ERROR', `DeepSeek request failed (HTTP ${response.status}); no automatic retry.${explanation ? ` Server explanation: ${explanation}` : ''}`, response.status);
      if (retryDelay !== undefined) failure.retryAfterMs = retryDelay;
      throw failure;
    }
    let raw;
    try { raw = await response.json(); } catch {
      if (controller.signal.aborted) throw fail('TIMEOUT', 'DeepSeek request timed out; no automatic retry.');
      throw fail('INVALID_RESPONSE', 'DeepSeek response is not valid JSON.');
    }
    return parseResponse(raw, allowToolCalls, captureUnexpectedToolCalls);
  })();
  try { return await Promise.race([request, timeout]); } finally { clearTimeout(timer); }
}

const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504]);

/** Retry truncation until complete, and bounded gateway failures, with identical requests. */
export async function complete({
  maxGatewayRetries = 3,
  gatewayRetryBaseMs = 2000,
  onGatewayRetry = event => console.error(`Server returned HTTP ${event.http_status}; retrying in ${event.delay_ms / 1000}s (${event.retry}/${event.max_retries}).`),
  retryTruncated = true,
  truncationRetryBaseMs = 2000,
  onTruncationRetry = event => console.error(`Output reached the length limit; retrying the same token budget in ${event.delay_ms / 1000}s (truncation retry ${event.retry}; Ctrl+C to stop).`),
  ...options
} = {}) {
  if (!Number.isSafeInteger(maxGatewayRetries) || maxGatewayRetries < 0 || maxGatewayRetries > 3
    || !Number.isSafeInteger(gatewayRetryBaseMs) || gatewayRetryBaseMs < 0 || gatewayRetryBaseMs > 7500
    || typeof onGatewayRetry !== 'function' || typeof retryTruncated !== 'boolean'
    || !Number.isSafeInteger(truncationRetryBaseMs) || truncationRetryBaseMs < 0 || truncationRetryBaseMs > 30000
    || typeof onTruncationRetry !== 'function') throw fail('INVALID_CONFIG', 'Invalid retry count or delay configuration.');
  const statuses = [];
  let truncations = 0;
  const transport = attempts => ({ attempts, transient_http_statuses: [...statuses],
    ...(truncations ? { truncated_responses: truncations } : {}) });
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await completeOnce(options);
      return statuses.length || truncations ? { ...response, transport: transport(attempt) } : response;
    } catch (error) {
      if (error.code === 'TRUNCATED_RESPONSE' && retryTruncated) {
        truncations++;
        const delay = Math.min(30000, truncationRetryBaseMs * 2 ** Math.min(truncations - 1, 15));
        onTruncationRetry({ retry: truncations, delay_ms: delay });
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      const transient = error.code === 'HTTP_ERROR' && TRANSIENT_GATEWAY_STATUSES.has(error.status);
      if (transient) statuses.push(error.status);
      if (!transient || statuses.length > maxGatewayRetries) {
        if (truncations || (statuses.length && (attempt > 1 || maxGatewayRetries > 0))) {
          error.transport = transport(attempt);
          if (transient) error.message = `DeepSeek request failed (HTTP ${error.status}); attempted ${attempt} times without gateway recovery. Resume later.`;
        }
        throw error;
      }
      const delay = Number.isSafeInteger(error.retryAfterMs)
        ? error.retryAfterMs : gatewayRetryBaseMs * 2 ** (statuses.length - 1);
      onGatewayRetry({ http_status: error.status, retry: statuses.length, max_retries: maxGatewayRetries, delay_ms: delay });
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}
