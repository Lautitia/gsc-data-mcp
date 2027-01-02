// Isolated child: real fixture OAuth, controlled failures at the data request boundary.
import assert from 'node:assert/strict';
import { Gaxios } from 'gaxios';
import { requestGoogle } from '../src/google.mjs';
import { prepare } from '../src/tools.mjs';
import { token } from './google.mjs';

assert.ok(process.env.HTTPS_PROXY?.startsWith('http://127.0.0.1:') && process.env.NODE_OPTIONS?.includes('loopback.cjs'));
const sites = prepare('list_sites');
const request = Gaxios.prototype.request;
async function check(fault, attempts, causeCode, code = 'NETWORK_ERROR') {
  const controller = new AbortController();
  let calls = 0;
  Gaxios.prototype.request = function (options) {
    if (options.url !== sites.url) return request.call(this, options);
    calls++;
    throw fault(controller);
  };
  await assert.rejects(requestGoogle(sites, controller.signal), error => {
    assert.equal(calls, attempts);
    assert.equal(error.details.code, code);
    assert.equal(error.details.attempts, attempts);
    assert.equal(error.details.causeCode, causeCode);
    assert.ok(!JSON.stringify(error.details).includes(token));
    return true;
  });
}

const reset = { code: 'ECONNRESET' };
for (const code of ['ECONNRESET', 'ECONNABORTED', 'EPIPE']) {
  await check(() => new Error(token, { cause: { cause: { code } } }), 2, code);
}
for (const code of ['ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE']) {
  await check(() => ({ code, message: token }), 1, code);
}
for (const code of [token, 'PRIVATE_TOKEN', 'https://private.invalid', '/private/key.json', 'ECONNRESET\n']) {
  await check(() => ({ code, message: token }), 1);
}
for (const cause of [{ response: { status: 403 } }, { status: 429 }, { code: 'ETIMEDOUT' }, { name: 'AbortError' }]) {
  await check(() => ({ ...reset, cause }), 1, cause.code ?? reset.code);
}
await check(controller => {
  controller.abort(token);
  return reset;
}, 1, reset.code);

process.env.GSC_TIMEOUT_MS = '10';
await check(() => {
  // Expire the budget before the event loop can deliver the timer's abort.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
  return reset;
}, 1, reset.code, 'TIMEOUT');
