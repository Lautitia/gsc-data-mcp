import { readFile } from 'node:fs/promises';
import { Gaxios } from 'gaxios';
import { JWT } from 'google-auth-library';

const scope = 'https://www.googleapis.com/auth/webmasters.readonly';
const http = new Gaxios();
let credentials;

export class GscError extends Error {
  constructor(code, message, status, reason) {
    super(message);
    this.details = { code, message, status, reason };
  }
}

async function serviceAccount() {
  const config = JSON.parse(await readFile(process.env.GOOGLE_APPLICATION_CREDENTIALS, 'utf8'));
  if (config.type !== 'service_account' || !config.client_email || !config.private_key) {
    throw new Error('Service account required.');
  }
  // Only accept local service account keys, not arbitrary external credential sources.
  return new JWT({
    email: config.client_email, key: config.private_key, scopes: [scope],
    transporter: new Gaxios({ timeout: 30000, redirect: 'error' }),
  });
}

function classify(status, json) {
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
  return new GscError(code, 'Google rejected the request.', status, reason);
}

export async function requestGoogle({ url, method, body }, signal) {
  const timeout = Number(process.env.GSC_TIMEOUT_MS ?? 30000);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300000) {
    throw new GscError('INVALID_ARGUMENT', 'GSC_TIMEOUT_MS must be an integer from 1 to 300000.');
  }
  let token;
  try {
    credentials ??= await serviceAccount();
    ({ token } = await credentials.getAccessToken());
    if (!token) throw new Error('Missing token.');
  } catch {
    credentials = undefined;
    throw new GscError('AUTHENTICATION', 'Check service account credentials and OAuth connectivity.');
  }

  const deadline = AbortSignal.timeout(timeout);
  let response;
  try {
    // Do not use an auth client's request(): it may replay a 403 after refreshing.
    response = await http.request({
      url, method, data: body, headers: { Authorization: 'Bearer ' + token },
      signal: AbortSignal.any([deadline, signal]), responseType: 'json',
      retry: false, redirect: 'manual', validateStatus: () => true,
    });
  } catch {
    if (deadline.aborted) throw new GscError('TIMEOUT', 'Google request timed out.');
    throw new GscError('NETWORK_ERROR', 'Google request failed.');
  }
  const { data, status } = response;
  if (status === 401) credentials = undefined;
  if (status !== 200) throw classify(status, data);
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.hasOwn(data, 'error')) {
    throw new GscError('INVALID_RESPONSE', 'Expected a Google JSON response.', status);
  }
  return data;
}
