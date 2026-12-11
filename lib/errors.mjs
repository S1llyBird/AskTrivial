// Export only diagnostic fields. Never serialize an Error's request, headers or stack.
function safeText(value, limit = 800) {
  let text = typeof value === 'string' ? value : '';
  for (const key of Object.keys(process.env).filter(name => /KEY|TOKEN|SECRET/i.test(name))) {
    const secret = process.env[key];
    if (secret) text = text.split(secret).join('[REDACTED]');
  }
  return text.replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-|hf_)[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, limit);
}

export function errorDetails(error, seen = new Set()) {
  if (error === null || typeof error !== 'object') {
    return { name: 'Error', code: null, message: safeText(error) || 'Unknown error.', status: null };
  }
  seen.add(error);
  const result = {
    name: safeText(error.name, 80) || 'Error',
    code: safeText(error.code, 80) || null,
    message: safeText(error.message) || 'Unknown error.',
    status: Number.isInteger(error.status) && error.status >= 100 && error.status <= 599 ? error.status : null,
  };
  if (error.networkCode) result.network_code = safeText(error.networkCode, 80);
  const transport = error.transport;
  const truncations = transport?.truncated_responses ?? 0;
  if (Number.isSafeInteger(truncations) && truncations >= 0
    && Number.isSafeInteger(transport?.attempts) && transport.attempts >= 1
    && truncations < transport.attempts && transport.attempts - truncations <= 4
    && Array.isArray(transport.transient_http_statuses)
    && transport.transient_http_statuses.length <= transport.attempts - truncations
    && transport.transient_http_statuses.every(status => [502, 503, 504].includes(status))) {
    result.transport = { attempts: transport.attempts, transient_http_statuses: [...transport.transient_http_statuses],
      ...(truncations ? { truncated_responses: truncations } : {}) };
  }
  if (error.cause && seen.size < 6 && !seen.has(error.cause)) result.cause = errorDetails(error.cause, seen);
  return result;
}

export function formatError(error) {
  const lines = [];
  for (let detail = errorDetails(error); detail; detail = detail.cause) {
    const codes = [detail.code, detail.network_code, detail.status ? `HTTP ${detail.status}` : null].filter(Boolean);
    lines.push(`${lines.length ? 'Cause' : 'Error'}: ${codes.length ? `[${codes.join(' / ')}] ` : ''}${detail.message}`);
  }
  return lines.join('\n');
}
