// Eval only. The stdio child observes its own parsed Google response before
// handing it to the server. No response, URL or credential goes to disk.
import { createHmac, randomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Gaxios } from 'gaxios';
import { connectGsc } from '../src/client.mjs';

function digest(key, value) {
  const json = JSON.stringify(value, (_, obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    return Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]]));
  });
  return createHmac('sha256', key).update(json).digest('hex');
}

// This preload is enabled only on the candidate child, not the direct calls.
// Check the prepared request after serialization and before each transmission.
function observe({ file, key, requests }) {
  const record = line => appendFileSync(file, line + '\n', { mode: 0o600 });
  const adapter = Gaxios.prototype._defaultAdapter;
  if (typeof adapter !== 'function') throw new Error('Missing Gaxios adapter');
  Gaxios.prototype._defaultAdapter = async function (options) {
    const url = String(options.url);
    const method = options.method;
    if (url === 'https://oauth2.googleapis.com/token' && method === 'POST') {
      return adapter.call(this, options);
    }
    let body;
    try {
      if (options.body != null) body = JSON.parse(options.body);
      if (requests.shift() !== digest(key, { url, method, body })) throw new Error();
    } catch {
      requests.length = 0;
      record('blocked');
      throw new Error('Unplanned request');
    }
    // Inspection is always last. Earlier full-suite cases have their own oracle.
    const inspection = requests.length === 0;
    const response = await adapter.call(this, options);
    if (inspection && response.status === 200) {
      const data = response.data;
      if (data && typeof data === 'object' && !Array.isArray(data) && !Object.hasOwn(data, 'error')) {
        record(digest(key, data));
      }
    }
    return response;
  };
  record('ready');
}

const preload = new URL(import.meta.url);
if (preload.searchParams.has('observe')) observe(JSON.parse(preload.searchParams.get('observe')));

export async function connectObserved(plans) {
  const key = randomBytes(32).toString('hex');
  const requests = plans.map(plan => digest(key, plan.direct));
  const dir = mkdtempSync(join(tmpdir(), 'gsc-capture-'));
  const file = join(dir, 'trace');
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  const lines = () => readFileSync(file, 'utf8').trim().split('\n');
  const previous = process.env.NODE_OPTIONS;
  let client;
  try {
    const url = new URL(import.meta.url);
    url.searchParams.set('observe', JSON.stringify({ file, key, requests }));
    process.env.NODE_OPTIONS = [previous, '--import=' + url.href].filter(Boolean).join(' ');
    client = await connectGsc();
    if (lines()[0] !== 'ready') throw new Error('Capture unavailable');
    let closed;
    const disconnect = () => closed ??= client.close();
    return {
      callTool: client.callTool,
      async fidelity(result) {
        // Inspection is last. Drain the child before accepting its trace, so
        // an extra attempt during shutdown cannot be missed.
        await disconnect();
        const [, captured, extra] = lines();
        if (captured === 'blocked' || extra) return 'FAIL';
        if (!captured) return 'UNVERIFIED';
        return result && captured === digest(key, result) ? 'PASS' : 'FAIL';
      },
      async close() {
        try { await disconnect(); } finally { cleanup(); }
      },
    };
  } catch (err) {
    try { await client?.close(); } finally { cleanup(); }
    throw err;
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
}
