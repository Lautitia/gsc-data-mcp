import { readFile } from 'node:fs/promises';
import { Gaxios } from 'gaxios';
import { JWT } from 'google-auth-library';
import { isCauseCode } from './diagnostics.mjs';

const scope = 'https://www.googleapis.com/auth/webmasters.readonly';
const http = new Gaxios();
const disconnects = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE']);
let credentials;

export class GscError extends Error {
  constructor(code, message, { status, reason, attempts = 0, causeCode } = {}) {
    super(message);
    this.details = { code, message, status, reason, attempts, causeCode };
  }
}

function transportError(error) {
  let causeCode;
  let retryable = true;
  // Gaxios may copy the fetch error code or leave it on a nested cause.
  for (let depth = 0; error && depth < 8; depth++, error = error.cause) {
    const { code, name, response, status, statusCode } = error;
    if (isCauseCode(code)) causeCode = code;
    if (response != null || status != null || statusCode != null ||
        name === 'AbortError' || name === 'TimeoutError' ||
        (code != null && !disconnects.has(code))) retryable = false;
  }
  return { causeCode, disconnected: !error && retryable && disconnects.has(causeCode) };
}

async function serviceAccount() {
  const config = JSON.parse(await readFile(process.env.GOOGLE_APPLICATION_CREDENTIALS, 'utf8'));
  if (config.type !== 'service_account' || !config.client_email || !config.private_key) {
    throw new Error('Service account required.');
  }
  // Only accept local service account keys, not arbitrary external credential sources.
  return new JWT({
    email: config.client_email, key: config.private_key, scopes: [scope],
    // The JWT token POST supplies its own retryConfig, even with retry: false.
    transporter: new Gaxios({ timeout: 30000, redirect: 'error', retryConfig: { retry: 0 } }),
  });
}

function classify(status, json, attempts) {
  const value = json?.error?.errors?.[0]?.reason ?? json?.error?.status;
  // Never forward upstream messages: these may include a full query, URL or token.
  const reason = typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value)
    ? value : undefined;
  let code = 'UPSTREAM_ERROR';
  if (status === 401) code = 'AUTHENTICATION';
  else if (status === 429) code = 'RATE_LIMITED';
  else if (status === 403) {
    code = /quota|limit|RESOURCE_EXHAUSTED/i.test(reason) ? 'QUOTA_EXCEEDED' : 'PERMISSION_DENIED';
  }
  return new GscError(code, 'Google rejected the request.', { status, reason, attempts });
}

export async function requestGoogle({ url, method, body, retryDisconnect = false }, signal) {
  const timeout = Number(process.env.GSC_TIMEOUT_MS ?? 30000);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300000) {
    throw new GscError('INVALID_ARGUMENT', 'GSC_TIMEOUT_MS must be an integer from 1 to 300000.');
  }
  let token;
  try {
    credentials ??= await serviceAccount();
    ({ token } = await credentials.getAccessToken());
    if (!token) throw new Error('Missing token.');
  } catch (error) {
    credentials = undefined;
    throw new GscError('AUTHENTICATION', 'Check service account credentials and OAuth connectivity.',
      { causeCode: transportError(error).causeCode });
  }

  const expiresAt = performance.now() + timeout;
  const deadline = AbortSignal.timeout(timeout);
  const combined = AbortSignal.any([deadline, signal]);
  let attempts = 0;
  let response;
  for (;;) {
    try {
      combined.throwIfAborted();
      attempts++;
      // Do not use an auth client's request(): it may replay a 403 after refreshing.
      response = await http.request({
        url, method, data: body, headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        signal: combined, responseType: retryDisconnect ? 'stream' : 'json',
        retry: false, redirect: 'manual', validateStatus: () => true,
      });
      // In JSON mode a reset mid-body loses the response in gaxios. Capture headers first.
      if (retryDisconnect) {
        const text = await response.text();
        try { response.data = JSON.parse(text); } catch { response.data = null; }
      }
      break;
    } catch (error) {
      const { causeCode, disconnected } = transportError(error);
      const details = { attempts, causeCode, status: response?.status };
      if (deadline.aborted || performance.now() >= expiresAt) {
        throw new GscError('TIMEOUT', 'Google request timed out.', details);
      }
      if (retryDisconnect && attempts === 1 && !response && disconnected && !combined.aborted) continue;
      throw new GscError('NETWORK_ERROR', 'Google request failed.', details);
    }
  }
  const { data, status } = response;
  if (status === 401) credentials = undefined;
  if (status !== 200) throw classify(status, data, attempts);
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.hasOwn(data, 'error')) {
    throw new GscError('INVALID_RESPONSE', 'Expected a Google JSON response.', { status, attempts });
  }
  return data;
}
