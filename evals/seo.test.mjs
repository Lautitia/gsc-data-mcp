// Black-box acceptance: only the Google endpoints and credentials are fixtures.
import assert from 'node:assert/strict';
import childProcess, { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startGoogle } from '../test/google.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const agent = process.env.SEO_AGENT_ROOT;
const audit = new URL('?audit', import.meta.url).href;
const run = promisify(execFile);
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const write = (path, data) => writeFile(path, JSON.stringify(data), { mode: 0o600 });

// Preload in the actual CLI only. Fail even if the caller swallows a denied launch.
function guard() {
  const log = join(process.env.HOME, 'launches');
  function deny() {
    appendFileSync(log, 'blocked\n');
    throw new Error('Only the local MCP server may run');
  }
  const spawn = childProcess.ChildProcess.prototype.spawn;
  childProcess.ChildProcess.prototype.spawn = function (options) {
    if (options.file !== process.execPath || options.args.length !== 2 ||
        options.args[1] !== join(root, 'bin/gsc-data-mcp.mjs')) deny();
    appendFileSync(log, 'stdio\n');
    return spawn.call(this, options);
  };
  childProcess.execFileSync = childProcess.spawnSync = childProcess.execSync = deny;
  syncBuiltinESMExports();
}

// Synthetic URL-prefix property. Response shapes follow the Search Console API:
// https://developers.google.com/webmaster-tools/v1/searchanalytics/query
// https://developers.google.com/webmaster-tools/v1/sitemaps/list
// https://developers.google.com/webmaster-tools/v1/urlInspection.index/inspect
const site = 'https://atelier.example.invalid';
const siteUrl = site + '/fr/';
const inspectionUrl = siteUrl + 'bleu';
const startDate = '2026-09-03', endDate = '2026-09-11';
const overall = {
  rows: [{ keys: ['verre souffle cobalt', inspectionUrl], clicks: 0, impressions: 83, ctr: 0, position: 12.75 }],
  responseAggregationType: 'byPage',
};
const full = {
  rows: [
    { keys: [startDate, inspectionUrl], clicks: 0, impressions: 17, ctr: 0 },
    { keys: ['2026-09-05', siteUrl + 'rose'], clicks: 2, impressions: 8, ctr: 0.25 },
    { keys: ['2026-09-06', siteUrl + 'jade'], clicks: 1, impressions: 4, ctr: 0.25 },
  ],
  metadata: { sample: [null, { preserved: false }] },
};
const short = { rows: [{ keys: [endDate, inspectionUrl], clicks: 0, impressions: 1, ctr: 0 }] };
const index = { inspectionResult: { indexStatusResult: {
  verdict: 'PASS', googleCanonical: inspectionUrl, lastCrawlTime: '2026-09-10T11:31:00Z',
} } };
const maps = { sitemap: [{ path: siteUrl + 'plans.xml', isPending: false, lastDownloaded: '2026-09-09T09:29:00Z' }] };
const failure = { error: { code: 503, message: 'Transient offline failure' } };

function approval(operations = ['generativeAi']) {
  return {
    stage: 'launch', environment: 'production', site, market: 'CA', language: 'fr', device: 'desktop',
    providers: { gsc: { available: true, authorized: true, maxCalls: 6, scopeRef: 'atelier-0903-0911-ca' } },
    gsc: {
      operations, siteUrl, startDate, endDate, countryFilter: 'CAN', rowLimit: 3, maxPages: 3,
      ...(operations.includes('index_inspect') ? { inspectionUrl } : {}),
    },
  };
}

async function fixture(t) {
  const google = await startGoogle();
  t.after(google.close);
  const home = google.env.HOME;
  const approved = join(home, 'approved.json');
  const dir = join(home, 'private');
  const projection = join(dir, 'plan.json');
  const log = join(home, 'launches');
  await mkdir(dir, { mode: 0o700 });
  await chmod(dir, 0o700);
  const approve = input => write(approved, { privateDir: dir, ...input });

  async function cli(script, args, expected) {
    await writeFile(log, '');
    const result = await run(process.execPath, [
      '--import', audit, resolve(agent, 'bin', script), ...args,
    ], { cwd: home, env: google.env, timeout: 30_000 }).catch(error => {
      if (error.code !== 1) throw error;
      return error;
    });
    const launches = await readFile(log, 'utf8');
    assert.doesNotMatch(launches, /blocked/);
    assert.equal(result.code ?? 0, expected, result.stderr + result.stdout);
    const report = JSON.parse(result.stdout);
    if (script === 'sources.mjs') assert.equal(launches, '');
    else {
      assert.equal(report.ok, expected === 0);
      assert.doesNotMatch(result.stdout + result.stderr, /verre souffle cobalt|offline-access-token-canary/);
      if (report.calls > 0) assert.match(launches, /stdio/);
    }
    return report;
  }
  return {
    google, dir, approved, approve, projection,
    plan: (file = projection) => cli('sources.mjs', ['plan', file, '--json'], 0),
    async execute(input, status = 0, target = dir) {
      if (input) await approve(input);
      return cli('gsc.mjs', ['execute', approved, '--mcp-root', root, '--private-dir', target], status);
    },
  };
}

function checkSearch(request, scope, startRow) {
  assert.equal(request.method, 'POST');
  assert.equal(request.path, '/webmasters/v3/sites/' + encodeURIComponent(siteUrl) + '/searchAnalytics/query');
  const { dimensionFilterGroups, ...body } = request.body;
  assert.deepEqual(body, {
    type: 'web', scope, startDate, endDate, rowLimit: 3, startRow,
    dimensions: scope === 'overall' ? ['query', 'page'] : ['date', 'page'],
  });
  assert.equal(dimensionFilterGroups.length, 1);
  assert.equal(dimensionFilterGroups[0].groupType ?? 'and', 'and');
  assert.deepEqual(dimensionFilterGroups[0].filters.map(({ dimension, operator, expression }) =>
    [dimension, operator, expression.toUpperCase()]).sort(), [
    ['country', 'equals', 'CAN'], ['device', 'equals', 'DESKTOP'],
  ]);
}

function envelope(data, requestedScope = 'generativeAi', startRow = 0) {
  return { data, meta: { requestedScope, startRow, rowLimit: 3,
    returnedRows: data.rows.length, limitReached: data.rows.length === 3 } };
}

async function evidence(f, plan, operation, calls, status, pages) {
  const task = plan.tasks.find(t => t.gscOperation === operation);
  assert.equal(task.status, status);
  const input = await read(f.projection);
  const receipts = input.receipts.filter(r => r.key === task.key);
  assert.equal(receipts.length, 1);
  const [receipt] = receipts;
  assert.equal(receipt.calls, calls);
  assert.equal(receipt.status, status === 'REUSED' ? 'success' : status.toLowerCase());
  const manifest = resolve(f.dir, receipt.ref);
  assert.ok(manifest.startsWith(f.dir + sep));
  const actual = await read(manifest);
  assert.deepEqual(actual.receipt, receipt);
  assert.equal(actual.pages.length, pages.length);
  for (const [i, { request }] of actual.pages.entries()) {
    assert.equal(request.siteUrl, siteUrl);
    if (operation === 'overall' || operation === 'generativeAi') {
      assert.equal(request.startDate, input.gsc.startDate);
      assert.equal(request.endDate, input.gsc.endDate);
      assert.equal(request.scope, operation);
      assert.equal(request.rowLimit, 3);
      assert.equal(request.startRow, i * 3);
    }
  }
  const files = actual.pages.map(p => join(dirname(manifest), p.file));
  assert.deepEqual(await Promise.all(files.map(read)), pages);
  return { key: task.key, files };
}

async function dropReceipt(_, projection) {
  const input = await read(projection);
  input.receipts = [];
  await write(projection, input);
}

if (import.meta.url === audit) guard();
else if (!agent?.trim()) throw new Error('Set SEO_AGENT_ROOT to a compatible executor checkout to run the CLI acceptance tests.');
else acceptance();

function acceptance() {
  test('S1: approved legacy routes, no AI or discovery, offline plan before and after', async t => {
    const f = await fixture(t);
    const input = approval(['overall', 'index_inspect', 'list_sitemaps']);
    await f.approve(input);
    const before = await f.plan(f.approved);
    assert.equal(JSON.stringify(before).includes(f.dir), false);
    const ready = before.tasks.filter(t => t.provider === 'gsc' && t.status === 'READY');
    assert.deepEqual(ready.map(t => t.gscOperation).sort(), ['index_inspect', 'list_sitemaps', 'overall']);
    assert.equal(f.google.tunnels.length, 0);
    for (const body of [overall, index, maps]) f.google.reply(body);
    const result = await f.execute();
    assert.equal(result.calls, 3);
    assert.ok(f.google.auth.length);
    const plan = await f.plan();
    assert.equal(plan.budgets.gsc.used, 3);
    const { requests } = f.google;
    assert.equal(requests.length, 3);
    checkSearch(requests[0], 'overall', 0);
    assert.equal(requests[1].method, 'POST');
    assert.equal(requests[1].path, '/v1/urlInspection/index:inspect');
    assert.equal(requests[1].body.siteUrl, siteUrl);
    assert.equal(requests[1].body.inspectionUrl, inspectionUrl);
    assert.equal(requests[2].method, 'GET');
    assert.equal(requests[2].path, '/webmasters/v3/sites/' + encodeURIComponent(siteUrl) + '/sitemaps');
    const pages = { overall: envelope(overall, 'overall'), index_inspect: index, list_sitemaps: maps };
    for (const [op, page] of Object.entries(pages)) {
      const { key } = await evidence(f, plan, op, 1, 'REUSED', [page]);
      assert.equal(key, ready.find(t => t.gscOperation === op).key);
    }
  });

  for (const scopes of [['overall', 'generativeAi'], ['generativeAi', 'overall']]) {
    test('S2: same batch, no evidence substitution: ' + scopes.join(' then '), async t => {
      const f = await fixture(t);
      const keys = new Set();
      for (const [i, scope] of scopes.entries()) {
        const data = scope === 'overall' ? overall : short;
        f.google.reply(data);
        const result = await f.execute(approval([scope]));
        assert.equal(result.calls, 1);
        assert.equal(result.used, i + 1);
        checkSearch(f.google.requests[i], scope, 0);
        const plan = await f.plan();
        assert.equal(plan.budgets.gsc.used, i + 1);
        keys.add((await evidence(f, plan, scope, 1, 'REUSED', [envelope(data, scope)])).key);
      }
      assert.equal(keys.size, 2);
      assert.equal((await f.execute(approval(scopes))).calls, 0);
      assert.equal(f.google.requests.length, 2);
    });
  }

  test('S2: a new date window or scope reference invalidates reuse, not prior costs', async t => {
    const f = await fixture(t);
    const input = approval();
    const keys = new Set();
    for (let i = 0; i < 3; i++) {
      if (i === 1) input.gsc.startDate = '2026-09-08';
      if (i === 2) input.providers.gsc.scopeRef = 'atelier-0908-0911-ca-second';
      f.google.reply(short);
      const result = await f.execute(input);
      assert.equal(result.calls, 1);
      assert.equal(result.used, i + 1);
      assert.equal(f.google.requests[i].body.startDate, input.gsc.startDate);
      keys.add((await evidence(f, await f.plan(), 'generativeAi', 1, 'REUSED', [envelope(short)])).key);
    }
    assert.equal(keys.size, 3);
    assert.equal(f.google.requests.length, 3);
  });

  test('S2: empty AI, wrong date and 503 remain distinguishable on disk and restart', async t => {
    const empty = { rows: [], responseAggregationType: 'byPage' };
    const outside = { rows: [{ keys: ['2026-09-12', inspectionUrl], clicks: 0, impressions: 4, ctr: 0 }] };
    const outcomes = new Set();
    const restarts = new Set();
    for (const body of [empty, outside, failure]) {
      const f = await fixture(t);
      f.google.reply(body, { status: body === failure ? 503 : 200 });
      const result = await f.execute(approval(), 1);
      assert.equal(result.calls, 1);
      const plan = await f.plan();
      const status = plan.tasks.find(task => task.gscOperation === 'generativeAi').status;
      if (body === outside) assert.ok(['MISMATCH', 'FAILED'].includes(status));
      else if (body === empty) await evidence(f, plan, 'generativeAi', 1, 'EMPTY', [envelope(empty)]);
      else await evidence(f, plan, 'generativeAi', 1, 'FAILED', []);
      outcomes.add(JSON.stringify([status, result.tasks[0].reason]));
      const restart = await f.execute(null, 1);
      assert.equal(restart.calls, 0);
      assert.equal(restart.tasks[0].status, status);
      restarts.add(JSON.stringify([status, restart.tasks[0].reason]));
      assert.equal(f.google.requests.length, 1);
      checkSearch(f.google.requests[0], 'generativeAi', 0);
    }
    assert.equal(outcomes.size, 3);
    assert.equal(restarts.size, 3);
  });

  test('S1: a link without inspection data or an empty sitemap entry cannot be reused', async t => {
    const f = await fixture(t);
    f.google.reply({ inspectionResult: { inspectionResultLink: inspectionUrl } });
    f.google.reply({ sitemap: [{}] });
    const result = await f.execute(approval(['index_inspect', 'list_sitemaps']), 1);
    assert.equal(result.calls, 2);
    assert.equal(result.tasks.length, 2);
    for (const task of result.tasks) {
      assert.equal(task.status, 'FAILED');
      assert.equal(task.reason, 'INVALID_RESPONSE');
    }
    assert.equal((await f.execute(null, 1)).calls, 0);
    assert.equal(f.google.requests.length, 2);
  });

  test('S2: a valid page on the same host but outside the approved prefix is not evidence', async t => {
    const f = await fixture(t);
    f.google.reply({ rows: [{ keys: [startDate, site + '/other/page'], clicks: 1, impressions: 5 }] });
    const result = await f.execute(approval(), 1);
    assert.equal(result.tasks[0].status, 'FAILED');
    assert.equal(result.tasks[0].reason, 'SCOPE_MISMATCH');
    assert.equal((await f.execute(null, 1)).calls, 0);
    assert.equal(f.google.requests.length, 1);
  });

  test('S2: keys without any metrics do not count as AI evidence', async t => {
    const f = await fixture(t);
    f.google.reply({ rows: [{ keys: [endDate, inspectionUrl] }] });
    const result = await f.execute(approval(), 1);
    assert.equal(result.tasks[0].status, 'FAILED');
    assert.equal(result.tasks[0].reason, 'INVALID_RESPONSE');
    assert.equal((await f.plan()).budgets.gsc.used, 1);
    assert.equal((await f.execute(null, 1)).calls, 0);
    assert.equal(f.google.requests.length, 1);
  });

  test('S3: the same approval cannot spend a second budget in another directory', async t => {
    const f = await fixture(t);
    const input = approval();
    input.providers.gsc.maxCalls = 1;
    f.google.reply(short);
    f.google.reply(short);
    assert.equal((await f.execute(input)).used, 1);
    const other = join(f.google.env.HOME, 'another');
    await mkdir(other, { mode: 0o700 });
    const auth = f.google.auth.length;
    const rejected = await f.execute(null, 1, other);
    assert.ok(rejected.error);
    assert.equal(f.google.auth.length, auth);
    assert.deepEqual(await readdir(other), []);
    assert.equal(Object.hasOwn(await read(f.projection), 'privateDir'), false);
    assert.equal((await f.execute()).calls, 0);
    assert.equal(f.google.requests.length, 1);
  });

  for (const [name, change] of [
    ['preview', a => { a.environment = 'preview'; }],
    ['unauthorized', a => { a.providers.gsc.authorized = false; }],
    ['missing scope', a => { delete a.providers.gsc.scopeRef; }],
    ['missing date', a => { delete a.gsc.endDate; }],
    ['unbound directory', a => { a.privateDir = undefined; }],
    ['zero budget', a => { a.providers.gsc.maxCalls = 0; }],
  ]) {
    test('S3: ' + name + ' blocks requests', async t => {
      const f = await fixture(t);
      const input = approval();
      change(input);
      await f.execute(input, 1);
      assert.equal(f.google.tunnels.length, 0);
    });
  }

  for (const budget of [true, false]) {
    test('S3: full first page stopped by ' + (budget ? 'call budget' : 'page limit'), async t => {
      const f = await fixture(t);
      const input = approval();
      if (budget) input.providers.gsc.maxCalls = 1;
      else input.gsc.maxPages = 1;
      f.google.reply(full);
      assert.equal((await f.execute(input, 1)).calls, 1);
      await evidence(f, await f.plan(), 'generativeAi', 1, 'FAILED', [envelope(full)]);
      assert.equal((await f.execute(null, 1)).calls, 0);
      assert.equal(f.google.requests.length, 1);
      checkSearch(f.google.requests[0], 'generativeAi', 0);
    });
  }

  for (const failed of [false, true]) {
    test('S4: one execution, two pages, second ' + (failed ? 'failed' : 'short') + ', restart', async t => {
      const f = await fixture(t);
      f.google.reply(full);
      if (failed) f.google.reply(failure, { status: 503 });
      else f.google.reply(short);
      const exit = failed ? 1 : 0;
      const result = await f.execute(approval(), exit);
      assert.equal(result.calls, 2);
      assert.equal(result.used, 2);
      checkSearch(f.google.requests[0], 'generativeAi', 0);
      checkSearch(f.google.requests[1], 'generativeAi', 3);
      const plan = await f.plan();
      assert.equal(plan.budgets.gsc.used, 2);
      const pages = [envelope(full)];
      if (!failed) pages.push(envelope(short, 'generativeAi', 3));
      await evidence(f, plan, 'generativeAi', 2, failed ? 'FAILED' : 'REUSED', pages);
      const restart = await f.execute(null, exit);
      assert.equal(restart.calls, 0);
      assert.equal(restart.used, 2);
      assert.equal(f.google.requests.length, 2);
    });
  }

  for (const [defect, damage] of [
    ['missing original', file => rm(file)],
    ['missing scope marker', file => write(file, short)],
    ['wrong scope marker', file => write(file, envelope(short, 'overall'))],
    ['deleted ledger', (_, projection) => rm(join(dirname(projection), 'ledger.json'))],
    ['deleted receipt', dropReceipt],
    ['deleted receipt and original', async (file, projection) => {
      await dropReceipt(file, projection);
      await rm(file);
    }],
  ]) {
    test('S2/V3: restart rejects ' + defect + ' without another request', async t => {
      const f = await fixture(t);
      f.google.reply(short);
      await f.execute(approval());
      const { files } = await evidence(f, await f.plan(), 'generativeAi', 1, 'REUSED', [envelope(short)]);
      await damage(files[0], f.projection);
      if (defect.startsWith('deleted receipt')) {
        const plan = await f.plan();
        assert.notEqual(plan.tasks.find(t => t.gscOperation === 'generativeAi').status, 'REUSED');
      }
      const rejected = await f.execute(null, 1);
      assert.ok(rejected.error);
      assert.equal(f.google.requests.length, 1);
    });
  }
}
