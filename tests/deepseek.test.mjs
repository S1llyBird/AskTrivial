import test from 'node:test';
import assert from 'node:assert/strict';
import { complete, toApiMessages } from '../lib/deepseek.mjs';

const key = 'test-secret-must-not-leak';
const messages = [{ role: 'user', content: 'What was the previously recorded value?' }];
const tool = { type: 'function', function: { name: 'read', parameters: { type: 'object' } } };
const response = (changes = {}) => ({
  model: 'deepseek-flash',
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '42' } }],
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  ...changes,
});
const mockFetch = data => async () => ({ ok: true, status: 200, json: async () => data });
const call = (options = {}) => complete({ apiKey: key, messages, retryTruncated: false, fetchImpl: mockFetch(response()), ...options });

test('DashScope uses enable_thinking and preserves budgets and tool capture without other thinking fields', async () => {
  for (const type of ['enabled', 'disabled']) {
    let captured;
    const result = await call({ requestFormat: 'dashscope', model: 'qwen3.8-flash',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', maxTokens: 8192,
      thinking: { type }, tools: [tool], allowToolCalls: true, fetchImpl: async (url, options) => {
        captured = { url, body: JSON.parse(options.body) };
        return mockFetch(response({ model: 'qwen3.8-flash' }))();
      } });
    assert.equal(captured.url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    assert.equal(captured.body.enable_thinking, type === 'enabled');
    assert.equal(captured.body.max_tokens, 8192);
    assert.equal(captured.body.stream, false);
    assert.equal(captured.body.tool_choice, 'auto');
    for (const field of ['thinking', 'reasoning_effort', 'requestFormat']) assert.equal(field in captured.body, false);
    assert.equal(result.model, 'qwen3.8-flash');
  }
  for (const options of [{ requestFormat: 'dashscope', reasoning_effort: 'high' }, { requestFormat: 'unknown' }]) {
    await assert.rejects(call({ ...options, fetchImpl: () => assert.fail('must not request') }), { code: 'INVALID_CONFIG' });
  }
});

test('Qwen medium sends top-level reasoning_effort without thinking_budget; other formats reject medium', async () => {
  let body;
  const result = await call({ requestFormat: 'dashscope', model: 'qwen3.8-flash', maxTokens: 8192,
    thinking: { type: 'enabled' }, reasoning_effort: 'medium', fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return mockFetch(response({ model: 'qwen3.8-flash' }))();
    } });
  assert.equal(result.model, 'qwen3.8-flash');
  assert.equal(body.enable_thinking, true);
  assert.equal(body.reasoning_effort, 'medium');
  assert.equal(body.max_tokens, 8192);
  assert.equal(body.thinking_budget, undefined);
  assert.equal(body.thinking, undefined);
  await assert.rejects(call({ reasoning_effort: 'medium' }), { code: 'INVALID_CONFIG' });
  await assert.rejects(call({ requestFormat: 'dashscope', thinking: { type: 'disabled' }, reasoning_effort: 'medium' }), { code: 'INVALID_CONFIG' });
});

test('Truncation retries continue beyond four attempts with identical budgets and input until completion', async () => {
  const requests = [], events = [];
  const result = await complete({ apiKey: key, messages, model: 'glm-5.3-flash', maxTokens: 8192,
    thinking: { type: 'enabled' }, reasoning_effort: 'high', truncationRetryBaseMs: 0,
    onTruncationRetry: event => events.push(event), fetchImpl: async (url, options) => {
      requests.push({ url, body: options.body, headers: options.headers });
      return mockFetch(requests.length <= 6 ? response({ choices: [{ finish_reason: 'length',
        message: { role: 'assistant', content: 'partial-do-not-use' } }] }) : response())();
    } });
  assert.equal(requests.length, 7);
  for (const r of requests) assert.deepEqual(r, requests[0]);
  const body = JSON.parse(requests[0].body);
  assert.equal(body.max_tokens, 8192);
  assert.equal(body.reasoning_effort, 'high');
  assert.deepEqual(body.messages, messages);
  assert.deepEqual(events.map(e => e.retry), [1, 2, 3, 4, 5, 6]);
  assert.equal(result.content, '42');
  assert.deepEqual(result.transport, { attempts: 7, transient_http_statuses: [], truncated_responses: 6 });
});

test('Truncation and gateway retries have independent counters', async () => {
  const outcomes = ['length', 502, 'length', 503, 504, 'stop'];
  let calls = 0;
  const result = await complete({ apiKey: key, messages, truncationRetryBaseMs: 0, gatewayRetryBaseMs: 0,
    onTruncationRetry: () => {}, onGatewayRetry: () => {}, fetchImpl: async () => {
      const outcome = outcomes[calls++];
      return typeof outcome === 'number' ? { ok: false, status: outcome }
        : mockFetch(response({ choices: [{ finish_reason: outcome, message: { role: 'assistant', content: '42' } }] }))();
    } });
  assert.equal(calls, 6);
  assert.deepEqual(result.transport, { attempts: 6, transient_http_statuses: [502, 503, 504], truncated_responses: 2 });
});

test('Truncation retries stop on authentication failure and retain attempt counts', async () => {
  let calls = 0;
  await assert.rejects(complete({ apiKey: key, messages, truncationRetryBaseMs: 0, onTruncationRetry: () => {},
    fetchImpl: async () => ++calls <= 5 ? mockFetch(response({ choices: [{ finish_reason: 'length',
      message: { role: 'assistant', content: key } }] }))() : { ok: false, status: 401 } }), error => {
    assert.equal(error.status, 401);
    assert.deepEqual(error.transport, { attempts: 6, transient_http_statuses: [], truncated_responses: 5 });
    assert.equal(JSON.stringify(error).includes(key), false);
    return true;
  });
  assert.equal(calls, 6);
});

test('Use captures tool_calls with explicit auto choice, permits empty text and never executes tools', async () => {
  let captured;
  const calls = [{ id: 'proposal', type: 'function', function: { name: 'save_note', arguments: '{"item":"blue umbrella"}' } }];
  const result = await call({ allowToolCalls: true, tools: [tool], fetchImpl: async (_url, options) => {
    captured = JSON.parse(options.body);
    return { ok: true, status: 200, json: async () => response({ choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant', content: null, tool_calls: calls,
    } }] }) };
  } });
  assert.equal(captured.tool_choice, 'auto');
  assert.deepEqual(result.toolCalls, calls);
  assert.equal(result.content, '');
  assert.equal(result.finishReason, 'tool_calls');
});

test('Use preserves text-only responses and malformed argument JSON for scoring', async () => {
  const text = await call({ tools: [tool], allowToolCalls: true });
  assert.deepEqual(text.toolCalls, []);
  const invalidArgs = await call({ tools: [tool], allowToolCalls: true, fetchImpl: mockFetch(response({ choices: [{
    finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: [{
      id: 'c', type: 'function', function: { name: 'read', arguments: 'not json' },
    }] },
  }] })) });
  assert.equal(invalidArgs.toolCalls[0].function.arguments, 'not json');
  await assert.rejects(call({ allowToolCalls: true, tools: [] }), { code: 'INVALID_CONFIG' });
});

test('Recall captures unexpected calls without retrying or changing request tools or tool_choice', async () => {
  const calls = [{ id: 'unexpected', type: 'function', function: { name: 'read', arguments: '{"path":"notes"}' } }];
  const data = response({ choices: [{ finish_reason: 'tool_calls', message: {
    role: 'assistant', content: '42', tool_calls: calls,
  } }] });
  for (const tools of [[], [tool]]) {
    const requests = [];
    const fetchImpl = async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return mockFetch(requests.length === 1 ? response() : data)();
    };
    await call({ tools, fetchImpl });
    const result = await call({ tools, captureUnexpectedToolCalls: true, fetchImpl });
    assert.equal(requests.length, 2); // One baseline request and one captured response, without retries.
    assert.deepEqual(requests[1], requests[0]);
    assert.equal(requests[1].body.tool_choice, tools.length ? 'none' : undefined);
    assert.equal('captureUnexpectedToolCalls' in requests[1].body, false);
    assert.deepEqual(result.toolCalls, calls);
    assert.deepEqual(result.raw, data);
    assert.equal(result.content, '42');
    assert.equal(result.finishReason, 'tool_calls');
    assert.equal(result.transport, undefined);
  }
  await assert.rejects(call({ captureUnexpectedToolCalls: 'true', fetchImpl: () => assert.fail('must not request') }),
    { code: 'INVALID_CONFIG' });
});

test('Recall capture does not mask malformed calls, abnormal termination, HTTP errors or timeouts', async () => {
  const validCall = { id: 'c', type: 'function', function: { name: 'read', arguments: '{}' } };
  for (const [finish_reason, tool_calls, code] of [
    ['tool_calls', {}, 'INVALID_RESPONSE'],
    ['tool_calls', [{}], 'INVALID_RESPONSE'],
    ['tool_calls', [{ ...validCall, function: { name: 'read', arguments: {} } }], 'INVALID_RESPONSE'],
    ['tool_calls', [validCall, validCall], 'INVALID_RESPONSE'],
    ['tool_calls', [], 'INVALID_RESPONSE'],
    ['stop', [validCall], 'INVALID_RESPONSE'],
    ['length', [validCall], 'TRUNCATED_RESPONSE'],
  ]) {
    let requests = 0;
    await assert.rejects(call({ captureUnexpectedToolCalls: true, fetchImpl: async () => {
      requests++;
      return mockFetch(response({ choices: [{ finish_reason, message: { role: 'assistant', content: '42', tool_calls } }] }))();
    } }), { code });
    assert.equal(requests, 1);
  }
  await assert.rejects(call({ captureUnexpectedToolCalls: true, fetchImpl: async () => ({ ok: false, status: 400 }) }),
    { code: 'HTTP_ERROR', status: 400 });
  await assert.rejects(call({ captureUnexpectedToolCalls: true, timeoutMs: 10, fetchImpl: () => new Promise(() => {}) }),
    { code: 'TIMEOUT' });
});

test('Recall retries truncation and returns complete tool calls as final observations', async () => {
  let requests = 0;
  const calls = [{ id: 'c', type: 'function', function: { name: 'read', arguments: '{}' } }];
  const result = await call({ captureUnexpectedToolCalls: true, retryTruncated: true, truncationRetryBaseMs: 0,
    onTruncationRetry: () => {}, fetchImpl: async () => mockFetch(response({ choices: [{
      finish_reason: ++requests === 1 ? 'length' : 'tool_calls',
      message: { role: 'assistant', content: null, tool_calls: calls },
    }] }))() });
  assert.equal(requests, 2);
  assert.deepEqual(result.toolCalls, calls);
  assert.deepEqual(result.transport, { attempts: 2, transient_http_statuses: [], truncated_responses: 1 });
});

test('Message conversion preserves text and tool pairing while excluding reasoning and evaluation metadata', () => {
  const history = [
    { role: 'system', content: 'system', answer: 'hidden' },
    { role: 'assistant', content: null, reasoning_content: 'private', target: true,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}', secret: 'drop' }, extra: 'drop' }] },
    { role: 'tool', content: '42', tool_call_id: 'c1', name: 'read', source_index: 8 },
    { role: 'assistant', content: 'Read complete.', reasoning_content: 'drop' },
  ];
  const original = structuredClone(history);
  const result = toApiMessages(history);
  assert.deepEqual(history, original);
  assert.deepEqual(result, [
    { role: 'system', content: 'system' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }] },
    { role: 'tool', content: '42', tool_call_id: 'c1', name: 'read' },
    { role: 'assistant', content: 'Read complete.' },
  ]);
});

test('Reject non-text payloads, orphan results and unfinished calls', () => {
  const action = { role: 'assistant', content: '', tool_calls: [{ id: 'x', type: 'function', function: { name: 'read', arguments: '{}' } }] };
  for (const invalid of [
    [], [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
    [{ role: 'tool', content: 'x', tool_call_id: 'missing' }], [action],
    [action, { role: 'user', content: 'next' }],
  ]) assert.throws(() => toApiMessages(invalid), { code: 'INVALID_MESSAGES' });
});

test('Parallel tool calls preserve pairing with out-of-order results', () => {
  const calls = ['a', 'b'].map(id => ({ id, type: 'function', function: { name: 'read', arguments: '{}' } }));
  const result = toApiMessages([
    { role: 'assistant', content: '', tool_calls: calls },
    { role: 'tool', content: 'B', tool_call_id: 'b' },
    { role: 'tool', content: 'A', tool_call_id: 'a' },
  ]);
  assert.equal(result[1].tool_call_id, 'b');
  assert.equal(result[2].tool_call_id, 'a');
});

test('Requests disable streaming and thinking, forbid execution and reject redirects', async () => {
  let captured;
  const data = response();
  const result = await call({ baseUrl: 'https://example.com/v1/', maxTokens: 777, tools: [tool],
    fetchImpl: async (url, options) => {
      captured = { url, options };
      return { ok: true, status: 200, json: async () => data };
    } });
  assert.equal(captured.url, 'https://example.com/v1/chat/completions');
  assert.equal(captured.options.redirect, 'error');
  assert.equal(captured.options.headers.Authorization, `Bearer ${key}`);
  assert.ok(captured.options.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(captured.options.body), {
    model: 'deepseek-flash', messages, stream: false, thinking: { type: 'disabled' },
    temperature: 0, max_tokens: 777, tools: [tool], tool_choice: 'none',
  });
  assert.equal(result.content, '42');
  assert.equal(result.reasoning, null);
  assert.equal(result.model, 'deepseek-flash');
  assert.equal(result.finishReason, 'stop');
  assert.deepEqual(result.usage, data.usage);
  assert.deepEqual(result.raw, data);
});

test('Requests without tools omit tool_choice and save the returned model id', async () => {
  const data = response({ model: 'actual-model-version' });
  let body;
  const result = await call({ fetchImpl: async (_url, options) => {
    body = JSON.parse(options.body);
    return { ok: true, status: 200, json: async () => data };
  } });
  assert.equal('tools' in body, false);
  assert.equal('tool_choice' in body, false);
  assert.equal(result.model, 'actual-model-version');
});

test('Missing keys and unsafe API URLs fail before sending requests', async () => {
  let calls = 0;
  const fetchImpl = () => { calls++; throw new Error('must not fetch'); };
  await assert.rejects(call({ apiKey: '', fetchImpl }), { code: 'API_KEY_MISSING' });
  for (const baseUrl of ['http://example.com', 'https://user:pass@example.com', 'https://example.com?token=x', 'https://example.com/#x']) {
    await assert.rejects(call({ baseUrl, fetchImpl }), { code: 'INVALID_CONFIG' });
  }
  assert.equal(calls, 0);
});

test('Require HTTPS except for the designated internal compatibility endpoint', async () => {
  for (const baseUrl of ['http://192.0.2.1:3000/v1', 'http://198.51.100.1:3000/v1', 'http://example.com/v1']) {
    await assert.rejects(call({ baseUrl, fetchImpl: async () => { throw new Error('must not fetch'); } }), { code: 'INVALID_CONFIG' });
  }
  let captured;
  await call({ baseUrl: 'http://10.19.129.90:3000/v1', fetchImpl: async (url) => {
    captured = url;
    return { ok: true, status: 200, json: async () => response() };
  } });
  assert.equal(captured, 'http://10.19.129.90:3000/v1/chat/completions');
});

test('HTTP and network failures do not leak keys or server error bodies or retry implicitly', async () => {
  let calls = 0;
  await assert.rejects(call({ fetchImpl: async () => {
    calls++;
    return { ok: false, status: 401, json: async () => ({ error: { message: key } }) };
  } }), error => error.code === 'HTTP_ERROR' && error.status === 401 && !String(error).includes(key));
  assert.equal(calls, 1);
  await assert.rejects(call({ fetchImpl: async () => { throw new Error(`network: ${key}`); } }),
    error => error.code === 'NETWORK_ERROR' && !String(error).includes(key) && !error.cause);
});

test('HTTP 550 exposes a sanitized explanation without secrets, unrelated fields or retries', async () => {
  let calls = 0;
  await assert.rejects(call({ fetchImpl: async () => {
    calls++;
    return { ok: false, status: 550, json: async () => ({
      error: { code: 'provider_error', message: `Unavailable ${key} Bearer another-secret\n` },
      headers: 'hidden-headers', request: 'hidden-prompt',
    }) };
  } }), error => {
    assert.equal(error.status, 550);
    assert.match(error.message, /provider_error.*Unavailable/);
    for (const secret of [key, 'another-secret', 'hidden-headers', 'hidden-prompt']) {
      assert.equal(error.message.includes(secret), false);
    }
    assert.equal(error.message.includes('\n'), false);
    return true;
  });
  assert.equal(calls, 1);
});

test('HTTP 550 preserves status on unreadable bodies and bounds long explanations', async () => {
  for (const json of [async () => { throw new Error('private-body'); },
    async () => ({ error: { message: 'x'.repeat(10000) } })]) {
    await assert.rejects(call({ fetchImpl: async () => ({ ok: false, status: 550, json }) }), error => {
      assert.equal(error.code, 'HTTP_ERROR');
      assert.equal(error.status, 550);
      assert.ok(error.message.length < 800);
      assert.equal(error.message.includes('private-body'), false);
      return true;
    });
  }
});

test('HTTP 502/503/504 retries identical requests, releases failed responses and records attempts', async () => {
  const requests = [], events = [];
  let released = 0;
  const result = await call({ gatewayRetryBaseMs: 1, onGatewayRetry: event => events.push(event),
    fetchImpl: async (url, options) => {
      requests.push({ url, body: options.body, headers: options.headers, redirect: options.redirect });
      const status = [502, 503, 504, 200][requests.length - 1];
      return status === 200 ? mockFetch(response())() : { ok: false, status,
        body: { cancel: async () => { released++; } },
        json: async () => { throw new Error('must not read server error body'); } };
    } });
  assert.equal(requests.length, 4);
  assert.equal(released, 3);
  for (const request of requests) assert.deepEqual(request, requests[0]);
  assert.deepEqual(events, [502, 503, 504].map((status, i) => ({
    http_status: status, retry: i + 1, max_retries: 3, delay_ms: 2 ** i,
  })));
  assert.deepEqual(result.transport, { attempts: 4, transient_http_statuses: [502, 503, 504] });
  assert.equal(result.content, '42');
});

test('Honor bounded Retry-After delays from gateways', async () => {
  const delays = [];
  let calls = 0;
  const result = await call({ gatewayRetryBaseMs: 5000, onGatewayRetry: event => delays.push(event.delay_ms),
    fetchImpl: async () => ++calls === 1
      ? { ok: false, status: 502, headers: { get: name => name === 'retry-after' ? '0.001' : null } }
      : mockFetch(response())() });
  assert.equal(result.content, '42');
  assert.deepEqual(delays, [1]);
});

test('Persistent HTTP 502 stops after four attempts with a resumable error and no server body leak', async () => {
  let calls = 0;
  await assert.rejects(call({ gatewayRetryBaseMs: 0, onGatewayRetry: () => {}, fetchImpl: async () => {
    calls++;
    return { ok: false, status: 502, json: async () => ({ message: key }) };
  } }), error => {
    assert.equal(error.code, 'HTTP_ERROR');
    assert.equal(error.status, 502);
    assert.match(error.message, /attempted 4 times/);
    assert.deepEqual(error.transport, { attempts: 4, transient_http_statuses: [502, 502, 502, 502] });
    assert.doesNotMatch(JSON.stringify(error), new RegExp(key));
    return true;
  });
  assert.equal(calls, 4);
});

test('Gateway retries can be disabled; other HTTP errors send only one request', async () => {
  for (const status of [400, 401, 429, 500, 502]) {
    let calls = 0;
    await assert.rejects(call({ ...(status === 502 ? { maxGatewayRetries: 0 } : {}), fetchImpl: async () => {
      calls++;
      return { ok: false, status };
    } }), error => error.code === 'HTTP_ERROR' && error.status === status && !error.transport);
    assert.equal(calls, 1);
  }
});

test('With truncation retries disabled, auth, network and truncation failures stop after gateway retries', async () => {
  for (const [code, next] of [
    ['HTTP_ERROR', async () => ({ ok: false, status: 401 })],
    ['NETWORK_ERROR', async () => { throw new Error(key); }],
    ['TRUNCATED_RESPONSE', mockFetch(response({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'half' } }] }))],
  ]) {
    let calls = 0;
    await assert.rejects(call({ gatewayRetryBaseMs: 0, onGatewayRetry: () => {}, fetchImpl: async () => {
      return ++calls === 1 ? { ok: false, status: 502 } : next();
    } }), error => {
      assert.equal(error.code, code);
      assert.deepEqual(error.transport, { attempts: 2, transient_http_statuses: [502] });
      assert.ok(!String(error).includes(key));
      return true;
    });
    assert.equal(calls, 2);
  }
});

test('Reject invalid retry configuration before sending requests', async () => {
  let calls = 0;
  for (const options of [{ maxGatewayRetries: -1 }, { maxGatewayRetries: 4 }, { maxGatewayRetries: 1.5 },
    { gatewayRetryBaseMs: -1 }, { gatewayRetryBaseMs: 7501 }, { onGatewayRetry: null },
    { retryTruncated: 1 }, { truncationRetryBaseMs: -1 }, { truncationRetryBaseMs: 30001 },
    { onTruncationRetry: null }]) {
    await assert.rejects(call({ ...options, fetchImpl: async () => { calls++; } }), { code: 'INVALID_CONFIG' });
  }
  assert.equal(calls, 0);
});

test('Known network codes in direct, cause and AggregateError chains are diagnosed without leaking raw errors', async () => {
  const privateUrl = 'https://private.invalid/secret-path?token=hidden';
  const privateText = `secret-body ${key} ${privateUrl}`;
  const coded = code => Object.assign(new Error(privateText), {
    code, url: privateUrl, headers: { Authorization: `Bearer ${key}` },
  });
  const cases = [
    [coded('UND_ERR_CONNECT_TIMEOUT'), 'UND_ERR_CONNECT_TIMEOUT', 'Connection establishment timed out'],
    [new TypeError(privateText, { cause: new Error(privateText, { cause: coded('ECONNRESET') }) }), 'ECONNRESET', 'Network connection reset'],
    [new TypeError(privateText, { cause: new AggregateError([new Error(privateText), coded('ENOTFOUND')], privateText) }), 'ENOTFOUND', 'DNS resolution failed'],
    [coded('CERT_HAS_EXPIRED'), 'CERT_HAS_EXPIRED', 'TLS certificate has expired'],
  ];
  for (const [sourceError, networkCode, detail] of cases) {
    let calls = 0;
    await assert.rejects(call({ fetchImpl: async () => { calls++; throw sourceError; } }), error => {
      assert.equal(error.code, 'NETWORK_ERROR');
      assert.equal(error.networkCode, networkCode);
      assert.ok(error.message.includes(detail));
      assert.equal('cause' in error, false);
      assert.deepEqual(Object.keys(error).sort(), ['code', 'name', 'networkCode']);
      const saved = JSON.stringify(error, Object.getOwnPropertyNames(error));
      for (const secret of [key, privateUrl, 'secret-body', 'Authorization']) assert.equal(saved.includes(secret), false);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('Unknown network codes, arbitrary messages and getters never enter diagnostics', async () => {
  let getterCalls = 0;
  const accessorError = new Error(key);
  for (const field of ['code', 'cause', 'errors']) Object.defineProperty(accessorError, field, {
    get() { getterCalls++; throw new Error(key); },
  });
  const { proxy, revoke } = Proxy.revocable([], {});
  revoke();
  for (const sourceError of [
    Object.assign(new Error(key), { code: `UNKNOWN_${key}`, cause: { message: key } }),
    accessorError,
    { errors: proxy },
    key,
    null,
  ]) {
    let calls = 0;
    await assert.rejects(call({ fetchImpl: async () => { calls++; throw sourceError; } }), error => {
      assert.equal(error.code, 'NETWORK_ERROR');
      assert.equal('networkCode' in error, false);
      assert.equal('cause' in error, false);
      assert.equal(error.message, 'DeepSeek network request failed; no automatic retry.');
      assert.equal(JSON.stringify(error, Object.getOwnPropertyNames(error)).includes(key), false);
      return true;
    });
    assert.equal(calls, 1);
  }
  assert.equal(getterCalls, 0);
});

test('Network error traversal limits cycles, depth, breadth and node counts', async () => {
  const known = { code: 'ETIMEDOUT' };
  const cycle = new AggregateError([], key);
  cycle.cause = cycle;
  cycle.errors = [cycle, known];
  await assert.rejects(call({ fetchImpl: async () => { throw cycle; } }), {
    code: 'NETWORK_ERROR', networkCode: 'ETIMEDOUT',
  });
  let tooDeep = known;
  for (let level = 0; level < 20; level++) tooDeep = { cause: tooDeep };
  const tooWide = new AggregateError([...Array.from({ length: 8 }, () => ({})), known], key);
  for (const sourceError of [tooDeep, tooWide]) {
    await assert.rejects(call({ fetchImpl: async () => { throw sourceError; } }), error => {
      assert.equal(error.code, 'NETWORK_ERROR');
      assert.equal('networkCode' in error, false);
      return true;
    });
  }
  let inspected = 0;
  const countedNode = depth => new Proxy({
    errors: depth ? Array.from({ length: 8 }, () => countedNode(depth - 1)) : [],
  }, {
    getOwnPropertyDescriptor(target, field) {
      if (field === 'code') inspected++;
      return Reflect.getOwnPropertyDescriptor(target, field);
    },
  });
  const wideGraph = countedNode(3);
  await assert.rejects(call({ fetchImpl: async () => { throw wideGraph; } }), { code: 'NETWORK_ERROR' });
  assert.ok(inspected > 0 && inspected <= 16);
});

test('Timeout aborts the request without retrying', async () => {
  let signal;
  let calls = 0;
  await assert.rejects(call({ timeoutMs: 10, fetchImpl: (_url, options) => {
    calls++;
    signal = options.signal;
    return new Promise(() => {});
  } }), { code: 'TIMEOUT' });
  assert.equal(signal.aborted, true);
  assert.equal(calls, 1);
});

test('Response body reading also obeys the timeout', async () => {
  await assert.rejects(call({ timeoutMs: 10, fetchImpl: async () => ({
    ok: true, status: 200, json: () => new Promise(() => {}),
  }) }), { code: 'TIMEOUT' });
});

test('Truncation, empty responses, unexpected tool calls and abnormal termination are not successes', async () => {
  const cases = [
    [{ finish_reason: 'length', message: { role: 'assistant', content: 'half' } }, 'TRUNCATED_RESPONSE'],
    [{ finish_reason: 'stop', message: { role: 'assistant', content: '  ' } }, 'INVALID_RESPONSE'],
    [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: [{}] } }, 'UNEXPECTED_TOOL_CALL'],
    [{ finish_reason: 'content_filter', message: { role: 'assistant', content: 'x' } }, 'INVALID_RESPONSE'],
  ];
  for (const [choice, code] of cases) {
    await assert.rejects(call({ fetchImpl: mockFetch(response({ choices: [choice] })) }), { code });
  }
});

test('Reject missing fields, malformed JSON and invalid token usage', async () => {
  for (const data of [null, { choices: [] }, response({ model: '' }), response({ usage: 'wrong' }), response({ usage: { total_tokens: -1 } })]) {
    await assert.rejects(call({ fetchImpl: mockFetch(data) }), { code: 'INVALID_RESPONSE' });
  }
  await assert.rejects(call({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error(key); } }) }),
    error => error.code === 'INVALID_RESPONSE' && !String(error).includes(key));
});
