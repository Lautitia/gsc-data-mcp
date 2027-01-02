import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseResult } from '../src/client.mjs';
import { email, readonly, startGoogle, token } from './google.mjs';

// Synthetic fixtures. API schemas:
// https://developers.google.com/webmaster-tools/v1/searchanalytics/query
// https://developers.google.com/search/blog/2026/12/search-console-api-ai-platforms
const siteUrl = 'sc-domain:example.com';
const query = { siteUrl, startDate: '2026-12-01', endDate: '2026-12-07' };
const privateTerm = 'private-query-canary';
const sitePath = '/webmasters/v3/sites/sc-domain%3Aexample.com';
const prefixPath = '/webmasters/v3/sites/https%3A%2F%2Fexample.com%2Fblog%2F';
const search = 'search_analytics';
const page = 'https://example.com/blog/a';
const data = {
  rows: [{ keys: ['sample', page], clicks: 1, impressions: 8, ctr: 0.125, position: 4.375 }],
  responseAggregationType: 'byPage',
};
const aiData = {
  rows: [{ keys: ['2026-12-03', page], clicks: 0, impressions: 3, ctr: 0 }],
  responseAggregationType: 'byPage',
};

// The wire oracle is independent of the MCP inputs and production adapters.
function analytics(fields, property = sitePath) {
  return {
    host: 'www.googleapis.com', method: 'POST', path: property + '/searchAnalytics/query',
    body: { startDate: '2026-12-01', endDate: '2026-12-07', type: 'web', rowLimit: 1000, ...fields },
  };
}

function get(path) {
  return { host: 'www.googleapis.com', method: 'GET', path, body: null };
}

function inspection(languageCode) {
  return {
    host: 'searchconsole.googleapis.com', method: 'POST', path: '/v1/urlInspection/index:inspect',
    body: { siteUrl: 'sc-domain:example.com', inspectionUrl: 'https://example.com/blog/a', languageCode },
  };
}

function meta(requestedScope, returnedRows, startRow = 0, rowLimit = 1000, limitReached = false) {
  return { requestedScope, startRow, rowLimit, returnedRows, limitReached };
}

function checkRedaction(text) {
  for (const marker of [privateTerm, email, token, 'BEGIN PRIVATE KEY', 'offline-key-id-canary',
    'googleapis.com', '127.0.0.1', 'offline-credentials.json', 'gsc-offline-', 'https://']) {
    assert.ok(!text.includes(marker), 'Private data in diagnostics');
  }
}

async function session(t, env = {}) {
  const google = await startGoogle();
  const client = new Client({ name: 'offline-evals', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../bin/gsc-data-mcp.mjs', import.meta.url))],
    env: { ...google.env, ...env },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const protocolErrors = [];
  client.onerror = error => protocolErrors.push(error.message);
  t.after(async () => {
    try {
      await client.close();
      checkRedaction(stderr);
      assert.deepEqual(protocolErrors, []);
    } finally {
      await google.close();
    }
  });
  await client.connect(transport);
  const { tools } = await client.listTools();

  async function call(name, args, expectedRequest, errorCode, count = expectedRequest ? 1 : 0) {
    const before = google.requests.length;
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 10000 });
    assert.deepEqual(google.requests.slice(before), Array(count).fill(expectedRequest), name);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    const value = JSON.parse(result.content[0].text);
    if (errorCode) {
      checkRedaction(JSON.stringify(result));
      assert.equal(result.isError, true);
      assert.deepEqual(Object.keys(value), ['error']);
      assert.equal(value.error.code, errorCode);
      assert.match(value.error.message, /\S/);
      assert.throws(() => parseResult(name, args, result), error => {
        assert.equal(error.code, errorCode);
        assert.equal(error.attempts, value.error.attempts);
        assert.equal(error.causeCode, value.error.causeCode);
        return true;
      });
      return value.error;
    }
    assert.ok(!result.isError, result.content[0].text.slice(0, 200));
    return value;
  }
  return { google, tools, call };
}

test('E01 exactly five read-only tools, no removed calls, only readonly OAuth', async t => {
  const { google, tools, call } = await session(t);
  assert.deepEqual(tools.map(tool => tool.name).sort(),
    ['get_sitemap', 'index_inspect', 'list_sitemaps', 'list_sites', 'search_analytics']);
  for (const name of ['submit_sitemap', 'detect_quick_wins', 'enhanced_search_analytics', 'unknown']) {
    await call(name, {}, null, 'UNKNOWN_TOOL');
  }
  assert.deepEqual(google.tunnels, []);
  google.reply({ siteEntry: [] });
  await call('list_sites', {}, get('/webmasters/v3/sites'));
  assert.deepEqual(google.auth, [{ host: 'oauth2.googleapis.com', method: 'POST', path: '/token', scope: readonly }]);
});

test('E02 legacy types, dimensions, totals, filters and raw response', async t => {
  const { google, call } = await session(t);
  for (const type of ['web', 'image', 'video', 'news']) {
    google.reply(data);
    const raw = await call(search, { ...query, type, dimensions: 'query,page' },
      analytics({ type, dimensions: ['query', 'page'] }));
    assert.deepEqual(raw, data);
  }
  const total = { rows: [{ clicks: 9, impressions: 20, ctr: 0.45, position: 3.75 }] };
  google.reply(total);
  assert.deepEqual(await call(search, query, analytics({})), total);
  google.reply(data);
  const filtered = await call(search, {
    ...query, rowLimit: 42, dimensions: 'query,page', aggregationType: 'byPage',
    pageFilter: '/blog/', queryFilter: 'amp', filterOperator: 'contains',
    countryFilter: 'USA', deviceFilter: 'MOBILE',
  }, analytics({
    dimensions: ['query', 'page'], rowLimit: 42, aggregationType: 'byPage',
    dimensionFilterGroups: [{ groupType: 'and', filters: [
      { dimension: 'page', operator: 'contains', expression: '/blog/' },
      { dimension: 'query', operator: 'contains', expression: 'amp' },
      { dimension: 'country', operator: 'equals', expression: 'USA' },
      { dimension: 'device', operator: 'equals', expression: 'MOBILE' },
    ] }],
  }));
  assert.deepEqual(filtered, data);
  google.reply(total);
  assert.deepEqual(await call(search, { ...query, regexFilter: '^sam.*' }, analytics({
    dimensionFilterGroups: [{ groupType: 'and', filters: [
      { dimension: 'query', operator: 'includingRegex', expression: '^sam.*' },
    ] }],
  })), total);
});

test('E03 scope isolation on success and refusal, with exact marker', async t => {
  const { google, tools, call } = await session(t);
  const schema = tools.find(tool => tool.name === search).inputSchema;
  assert.ok(schema.properties.startRow);
  assert.deepEqual(schema.properties.scope.enum.toSorted(), ['generativeAi', 'overall']);
  for (const [scope, impressions] of [['overall', 7], ['generativeAi', 3]]) {
    const args = {
      ...query, scope, dimensions: 'date,page,country,device', pageFilter: page,
      countryFilter: 'USA', deviceFilter: 'DESKTOP', startDate: '2026-05-18',
    };
    const request = analytics({
      scope, startDate: '2026-05-18', dimensions: ['date', 'page', 'country', 'device'],
      dimensionFilterGroups: [{ groupType: 'and', filters: [
        { dimension: 'page', operator: 'equals', expression: 'https://example.com/blog/a' },
        { dimension: 'country', operator: 'equals', expression: 'USA' },
        { dimension: 'device', operator: 'equals', expression: 'DESKTOP' },
      ] }],
    });
    const sample = { rows: [{ keys: ['2026-12-03', page, 'usa', 'DESKTOP'], clicks: 0, impressions, ctr: 0 }] };
    google.reply(sample);
    assert.deepEqual(await call(search, args, request), { data: sample, meta: meta(scope, 1) });
    google.reply({ error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } }, { status: 403 });
    await call(search, args, request, 'PERMISSION_DENIED');
  }
});

test('E04 invalid arguments fail separately before OAuth or data access', async t => {
  const { google, call } = await session(t);
  const ai = { scope: 'generativeAi' };
  for (const bad of [
    { ...ai, dimensions: 'query,page' }, { ...ai, queryFilter: privateTerm },
    { ...ai, regexFilter: '.*' }, { ...ai, type: 'image' }, { ...ai, type: 'discover' },
    { ...ai, type: 'webMultimodal' }, { ...ai, dimensions: 'searchAppearance' },
    { ...ai, startDate: '2026-05-17' }, { scope: 'generativeAI' }, { scopeRef: 'overall' },
    { queryFilter: 'sample', regexFilter: '.*' }, { startDate: '2026-02-29' },
    { startDate: '2026-12-08' }, { endDate: '2026-13-03' }, { dimensions: 'page,page' },
    { dimensions: 'page,query', aggregationType: 'byProperty' },
    { pageFilter: page, aggregationType: 'byProperty' },
    { rowLimit: 0 }, { rowLimit: 25001 }, { rowLimit: 1.1 }, { rowLimit: '1000' },
    { startRow: -1 }, { startRow: 0.5 }, { startRow: '0' }, { startRow: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await call(search, { ...query, ...bad }, null, 'INVALID_ARGUMENT');
  }
  assert.deepEqual(google.tunnels, []);
});

test('E05 raw data fidelity for absent, empty, zero, null and unknown fields', async t => {
  const { google, call } = await session(t);
  for (const [sample, count] of [
    [{ responseAggregationType: 'byProperty' }, 0],
    [{ rows: [] }, 0],
    [{ rows: null }, 0],
    [{ rows: [{ clicks: 0, impressions: 5, ctr: 0 }] }, 1],
    [{ rows: [{ clicks: 1, impressions: 3, ctr: 0.333333, keys: null, future: { a: [0, null] } }],
      metadata: { first_incomplete_date: '2026-12-07', future: { nested: true } },
      responseAggregationType: 'byProperty', newField: null }, 1],
  ]) {
    google.reply(sample);
    assert.deepEqual(await call(search, query, analytics({})), sample);
    google.reply(sample);
    const marked = await call(search, { ...query, scope: 'generativeAi' }, analytics({ scope: 'generativeAi' }));
    assert.deepEqual(marked, { data: sample, meta: meta('generativeAi', count) });
  }
});

test('E06 explicit single-page reads: 51, 25000, exact limit, empty and failed continuation', async t => {
  const { google, call } = await session(t);
  const rows = Array.from({ length: 25000 }, (_, i) => ({
    keys: ['q' + i], clicks: 0, impressions: 1, ctr: 0, position: 2,
  }));
  for (const [length, rowLimit, reached] of [[51, 1000, false], [25000, 25000, true]]) {
    const sample = { rows: rows.slice(0, length) };
    google.reply(sample);
    const result = await call(search, { ...query, dimensions: 'query', rowLimit, startRow: 0 },
      analytics({ dimensions: ['query'], rowLimit, startRow: 0 }));
    assert.equal(result.data.rows.length, length);
    assert.deepEqual(result, { data: sample, meta: meta('overall', length, 0, rowLimit, reached) });
  }
  const first = { ...query, dimensions: 'query', startRow: 0, rowLimit: 2 };
  const firstRequest = analytics({ dimensions: ['query'], startRow: 0, rowLimit: 2 });
  const continuation = { ...query, dimensions: 'query', startRow: 2, rowLimit: 2 };
  const request = analytics({ dimensions: ['query'], startRow: 2, rowLimit: 2 });
  for (const next of [[], [rows[2]], null]) {
    const full = { rows: rows.slice(0, 2) };
    google.reply(full);
    assert.deepEqual(await call(search, first, firstRequest),
      { data: full, meta: meta('overall', 2, 0, 2, true) });
    if (next === null) {
      google.reply({ error: { code: 503, message: 'unavailable' } }, { status: 503 });
      await call(search, continuation, request, 'UPSTREAM_ERROR');
    } else {
      google.reply({ rows: next });
      assert.deepEqual(await call(search, continuation, request),
        { data: { rows: next }, meta: meta('overall', next.length, 2, 2) });
    }
  }
});

// https://developers.google.com/webmaster-tools/v1/sites/list
// https://developers.google.com/webmaster-tools/v1/sitemaps/list
// https://developers.google.com/webmaster-tools/v1/sitemaps/get
// https://developers.google.com/webmaster-tools/v1/urlInspection.index/inspect
const map = {
  path: 'https://example.com/maps/a.xml?x=1&v=2', lastDownloaded: '2026-12-07T10:20:30Z',
  isPending: false, contents: [{ type: 'web', submitted: '42', future: null }], extra: { x: 1 },
};
const inspected = { inspectionResult: {
  indexStatusResult: { verdict: 'PASS', referringUrls: [page], future: { nested: true } },
  richResultsResult: { detectedItems: [] }, nextField: null,
} };

test('E07 site, sitemap and inspection paths, parameters and unabridged bodies', async t => {
  const { google, call } = await session(t);
  const sites = { siteEntry: [{ siteUrl, permissionLevel: 'siteFullUser', newField: 0 }] };
  const maps = { sitemap: [map], other: false };
  for (const [name, args, sample, request] of [
    ['list_sites', {}, sites, get('/webmasters/v3/sites')],
    ['list_sitemaps', { siteUrl, sitemapIndex: 'https://example.com/maps/index.xml?lang=en' }, maps,
      get(sitePath + '/sitemaps?sitemapIndex=https%3A%2F%2Fexample.com%2Fmaps%2Findex.xml%3Flang%3Den')],
    ['get_sitemap', { siteUrl, feedpath: map.path }, map,
      get(sitePath + '/sitemaps/https%3A%2F%2Fexample.com%2Fmaps%2Fa.xml%3Fx%3D1%26v%3D2')],
    ['index_inspect', { siteUrl, inspectionUrl: page, languageCode: 'zh-CN' }, inspected, inspection('zh-CN')],
  ]) {
    google.reply(sample);
    assert.deepEqual(await call(name, args, request), sample);
  }
});

test('E08 errors retain status and reason without leaking, retrying or changing property', async t => {
  const { google, call } = await session(t, { GSC_TIMEOUT_MS: '500' });
  const args = { ...query, siteUrl: 'https://example.com/blog/', queryFilter: privateTerm };
  const request = analytics({
    dimensionFilterGroups: [{ groupType: 'and', filters: [
      { dimension: 'query', operator: 'equals', expression: privateTerm },
    ] }],
  }, prefixPath);
  for (const [status, reason, code] of [
    [403, 'insufficientPermissions', 'PERMISSION_DENIED'],
    [403, 'quotaExceeded', 'QUOTA_EXCEEDED'],
    [401, 'authError', 'AUTHENTICATION'],
    [429, 'rateLimitExceeded', 'RATE_LIMITED'],
    [503, 'backendError', 'UPSTREAM_ERROR'],
  ]) {
    const message = [email, token, privateTerm].join(' ');
    google.reply({ error: { code: status, message, errors: [{ reason, message }] } }, { status });
    const error = await call(search, args, request, code);
    assert.equal(error.status, status);
    assert.equal(error.reason, reason);
    // A rejected token is discarded; only the caller's next request refreshes it.
    if (status === 401) assert.equal(google.auth.length, 1);
    if (status === 429) assert.equal(google.auth.length, 2);
  }
  for (const malformed of [null, [], { error: { message: privateTerm } }, { rows: {} }, { rows: [null] }]) {
    google.reply(malformed);
    await call(search, args, request, 'INVALID_RESPONSE');
  }
  google.reply('invalid JSON ' + privateTerm, { raw: true });
  const malformed = await call(search, args, request, 'INVALID_RESPONSE');
  assert.equal(malformed.status, 200);
  google.reply(null, { disconnect: true });
  await call(search, args, request, 'NETWORK_ERROR');
  google.reply(null, { hang: true });
  await call(search, args, request, 'TIMEOUT');
});

test('E09 model-free client reads the three consumer routes and AI through the proxy', async t => {
  const google = await startGoogle();
  t.after(() => google.close());
  const tasks = [
    [search, { ...query, dimensions: 'query,page' }],
    ['list_sitemaps', { siteUrl }],
    ['index_inspect', { siteUrl, inspectionUrl: page }],
    [search, { ...query, dimensions: 'date,page', scope: 'generativeAi', startRow: 0 }],
  ];
  const maps = { sitemap: [map] };
  for (const sample of [data, maps, inspected, aiData]) google.reply(sample);
  const app = fileURLToPath(new URL('./client-run.mjs', import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [app, JSON.stringify(tasks)],
    { env: google.env, timeout: 15000 });
  checkRedaction(stderr);
  assert.deepEqual(JSON.parse(stdout), [
    data, maps, inspected, { data: aiData, meta: meta('generativeAi', 1) },
  ]);
  assert.deepEqual(google.requests, [
    analytics({ dimensions: ['query', 'page'] }), get(sitePath + '/sitemaps'), inspection('en-US'),
    analytics({ dimensions: ['date', 'page'], scope: 'generativeAi', startRow: 0 }),
  ]);
  assert.ok(google.auth.length > 0);
  assert.deepEqual(new Set(google.tunnels), new Set([
    'oauth2.googleapis.com:443', 'www.googleapis.com:443', 'searchconsole.googleapis.com:443',
  ]));
});

const sitesRequest = get('/webmasters/v3/sites');

test('E10 list_sites retries one disconnect with the same token and unchanged result', async t => {
  const { google, call } = await session(t);
  const sites = { siteEntry: [{ siteUrl, permissionLevel: 'siteOwner' }] };
  google.reply(null, { disconnect: true });
  google.reply(sites);
  assert.deepEqual(await call('list_sites', {}, sitesRequest, undefined, 2), sites);
  assert.equal(google.auth.length, 1);
});

test('E10 list_sites stops at two disconnects and reports only safe diagnostics', async t => {
  const { google, call } = await session(t);
  google.reply(null, { disconnect: true });
  google.reply(null, { disconnect: true });
  assert.deepEqual(await call('list_sites', {}, sitesRequest, 'NETWORK_ERROR', 2), {
    code: 'NETWORK_ERROR', message: 'Google request failed.', causeCode: 'ECONNRESET', attempts: 2,
  });
  assert.equal(google.auth.length, 1);
});

test('E10 all four budgeted tools stop at the first disconnect, including GETs', async t => {
  const { google, call } = await session(t);
  const feedpath = 'https://example.com/a.xml';
  for (const [name, args, request] of [
    [search, query, analytics({})],
    ['list_sitemaps', { siteUrl }, get(sitePath + '/sitemaps')],
    ['get_sitemap', { siteUrl, feedpath }, get(sitePath + '/sitemaps/https%3A%2F%2Fexample.com%2Fa.xml')],
    ['index_inspect', { siteUrl, inspectionUrl: page }, inspection('en-US')],
  ]) {
    google.reply(null, { disconnect: true });
    const error = await call(name, args, request, 'NETWORK_ERROR');
    assert.equal(error.attempts, 1);
    assert.equal(error.causeCode, 'ECONNRESET');
  }
});

test('E10 list_sites never retries HTTP responses, including truncated bodies', async t => {
  const { google, call } = await session(t);
  for (const [status, reason, code] of [
    [403, 'insufficientPermissions', 'PERMISSION_DENIED'],
    [403, 'quotaExceeded', 'QUOTA_EXCEEDED'],
    [429, 'rateLimitExceeded', 'RATE_LIMITED'],
    [401, 'authError', 'AUTHENTICATION'],
    [400, 'badRequest', 'UPSTREAM_ERROR'],
    [503, 'backendError', 'UPSTREAM_ERROR'],
  ]) {
    google.reply({ error: { message: token, errors: [{ reason }] } }, { status });
    const error = await call('list_sites', {}, sitesRequest, code);
    assert.equal(error.status, status);
    assert.equal(error.reason, reason);
    assert.equal(error.attempts, 1);
    if (status === 401) assert.equal(google.auth.length, 1);
  }
  google.reply('not JSON ' + token, { raw: true });
  assert.equal((await call('list_sites', {}, sitesRequest, 'INVALID_RESPONSE')).attempts, 1);
  for (const status of [200, 403]) {
    google.reply(null, { status, truncate: true });
    const error = await call('list_sites', {}, sitesRequest, 'NETWORK_ERROR');
    assert.equal(error.attempts, 1);
    assert.equal(error.status, status);
  }
  google.reply(null, { disconnect: true });
  google.reply({ error: { message: token } }, { status: 429 });
  assert.equal((await call('list_sites', {}, sitesRequest, 'RATE_LIMITED', 2)).attempts, 2);
});

test('E10 OAuth recovers from one reset before a single list_sites request', async t => {
  const { google, call } = await session(t);
  assert.equal((await call('list_sites', { retryDisconnect: true }, null, 'INVALID_ARGUMENT')).attempts, 0);
  assert.deepEqual(google.tunnels, []);
  google.failAuth({ disconnect: true });
  google.reply({ siteEntry: [] });
  assert.deepEqual(await call('list_sites', {}, sitesRequest), { siteEntry: [] });
  assert.equal(google.auth.length, 2);
});

test('E10 OAuth stops after three resets without making a data request', async t => {
  const { google, call } = await session(t);
  for (let i = 0; i < 3; i++) google.failAuth({ disconnect: true });
  const error = await call('list_sites', {}, null, 'AUTHENTICATION');
  assert.equal(google.auth.length, 3);
  assert.deepEqual(error, {
    code: 'AUTHENTICATION', message: 'Check service account credentials and OAuth connectivity.',
    attempts: 0, causeCode: 'ECONNRESET',
  });
});

test('E10 OAuth retries eligible HTTP failures at most three times', async t => {
  const { google, call } = await session(t);
  for (const status of [408, 429, 503, 503]) {
    google.failAuth({ status, body: { error: 'temporarily_unavailable', error_description: token } });
  }
  assert.equal((await call('list_sites', {}, null, 'AUTHENTICATION')).attempts, 0);
  assert.equal(google.auth.length, 4);
});

test('E10 OAuth does not retry invalid_grant or expose the rejection', async t => {
  const { google, call } = await session(t);
  google.failAuth({ status: 400, body: { error: 'invalid_grant', error_description: email + token } });
  const error = await call('list_sites', {}, null, 'AUTHENTICATION');
  assert.equal(google.auth.length, 1);
  assert.deepEqual(error, {
    code: 'AUTHENTICATION', message: 'Check service account credentials and OAuth connectivity.', attempts: 0,
  });
});

test('E10 CONNECT reset retries but an unclassified proxy close does not', async t => {
  const { google, call } = await session(t);
  google.reply(null, { tunnel: 'reset' });
  google.reply({ siteEntry: [] });
  assert.deepEqual(await call('list_sites', {}, sitesRequest), { siteEntry: [] });
  google.reply(null, { tunnel: 'end' });
  const error = await call('list_sites', {}, null, 'NETWORK_ERROR');
  assert.equal(error.attempts, 1);
  assert.equal(error.causeCode, undefined);
  assert.deepEqual(google.tunnels, ['oauth2.googleapis.com:443', ...Array(3).fill('www.googleapis.com:443')]);
});

test('E10 a timeout is final and two list_sites attempts share one deadline', async t => {
  const { google, call } = await session(t, { GSC_TIMEOUT_MS: '800' });
  google.reply(null, { hang: true });
  assert.equal((await call('list_sites', {}, sitesRequest, 'TIMEOUT')).attempts, 1);
  // Each delay fits in 800 ms, but both cannot fit in the shared budget.
  google.reply(null, { delay: 550, disconnect: true });
  google.reply({ siteEntry: [] }, { delay: 550 });
  assert.equal((await call('list_sites', {}, sitesRequest, 'TIMEOUT', 2)).attempts, 2);
});

test('E10 nested transport codes, cancellation and expired deadlines', async t => {
  const google = await startGoogle();
  t.after(google.close);
  const app = fileURLToPath(new URL('./transport.mjs', import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [app],
    { env: google.env, timeout: 10000 });
  checkRedaction(stdout + stderr);
  assert.equal(google.auth.length, 1);
  assert.deepEqual(google.requests, []);
});
