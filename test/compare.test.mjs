import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { readdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compareReportLinks } from '../evals/inspection.mjs';
import { email, startGoogle, token } from './google.mjs';

const cli = fileURLToPath(new URL('../evals/compare.mjs', import.meta.url));
const executable = fileURLToPath(new URL('../bin/gsc-data-mcp.mjs', import.meta.url));
const guard = new URL('?guard', import.meta.url).href;
const execute = promisify(childProcess.execFile);

// In both subprocesses only the candidate stdio binary may be launched, never a model.
if (import.meta.url === guard) {
  const deny = () => {
    appendFileSync(join(process.env.HOME, 'blocked'), 'process');
    throw new Error('Unexpected process');
  };
  const spawn = childProcess.ChildProcess.prototype.spawn;
  childProcess.ChildProcess.prototype.spawn = function (options) {
    if (options.file !== process.execPath || options.args.length !== 2 || options.args[1] !== executable) deny();
    return spawn.call(this, options);
  };
  childProcess.spawnSync = childProcess.execSync = childProcess.execFileSync = deny;
  syncBuiltinESMExports();
} else acceptance();

// Synthetic Google contracts: https://developers.google.com/webmaster-tools/v1/searchanalytics/query
const siteUrl = 'https://secret.example.invalid/blog/';
const feedpath = siteUrl + 'private.xml?lang=fr';
const inspectionUrl = siteUrl + 'private-page';
const startDate = '2026-06-05', endDate = '2026-06-11';
const approval = { siteUrl, startDate, endDate, feedpath, inspectionUrl, budget: 19 };
const total = impressions => ({
  rows: [{ impressions, clicks: 0, ctr: 0 }], responseAggregationType: 'byProperty',
});
const ai = total(12), overall = total(99);
const row = (suffix, impressions = 3) => ({
  keys: [startDate, siteUrl + suffix], clicks: 0, impressions, ctr: 0, unknown: { a: [1, null] },
});
const first = row('first'), second = row('second');
const page = (...rows) => ({ rows, responseAggregationType: 'byPage', metadata: { future: [1, null] } });
const details = page(first, first, second);
const map = { path: feedpath, contents: [{ type: 'web' }], isPending: false };
const link = (id, property = siteUrl) =>
  'https://search.google.com/search-console/inspect?resource_id=' + encodeURIComponent(property) + '&id=' + id;
const linked = (id, property) => ({ inspectionResult: {
  inspectionResultLink: link(id, property), indexStatusResult: { verdict: 'PASS', extra: null },
} });
const inspection = linked('private-1');
const trio = (a, mcp = a, b = a) => [a, mcp, b];
const totals = [ai, ...trio(overall), ...trio(ai)];
const beforeInspection = [...totals, ...trio(details), ...trio(page(first)), ...trio(map)];

async function fixture(t, inspectionOnly = false) {
  const google = await startGoogle();
  t.after(google.close);
  const { env, requests } = google;
  env.NODE_OPTIONS += ' --import=' + guard;
  env.TMPDIR = env.HOME;
  const file = join(env.HOME, 'private-approval.json');
  const input = inspectionOnly ? { siteUrl, inspectionUrl, budget: 3 } : approval;
  const flags = ['--authorized', file, ...(inspectionOnly ? ['--inspection-only'] : [])];
  async function run(status, bodies = [], patches = {}, args = flags, fault) {
    await writeFile(file, JSON.stringify({ ...input, ...patches }), { mode: 0o600 });
    const inject = fault ? ' --import=' + new URL('./inspection-fault.mjs?' + fault, import.meta.url).href : '';
    for (const body of bodies) google.reply(body, body?.error ? { status: body.error.code } : {});
    const before = requests.length;
    const result = await execute(process.execPath, [cli, ...args], {
      env: { ...env, NODE_OPTIONS: env.NODE_OPTIONS + inject }, cwd: env.HOME, timeout: 20_000,
    }).catch(error => {
      if (error.code !== 1) throw error;
      return error;
    });
    const { stdout, stderr } = result;
    assert.equal(stderr, '');
    for (const secret of [file, 'private', 'secret.example', '2026-', 'https:', 'future', email, token]) {
      assert.ok(!stdout.includes(secret), 'Unredacted report');
    }
    const report = JSON.parse(stdout);
    assert.equal(report.status, status, stdout);
    assert.equal(result.code ?? 0, status === 'PASS' ? 0 : 1);
    assert.equal(requests.length - before, bodies.length);
    const stoppedBeforeRequest = fault === 'wrongRequest' || report.error?.code === 'AUTHENTICATION';
    assert.equal(report.calls, bodies.length + Number(stoppedBeforeRequest));
    assert.ok(!(await readdir(env.HOME)).some(name => name.startsWith('gsc-capture-')));
    return report;
  }
  return { run, google, file };
}

function acceptance() {
  test('offline comparison: reject implicit, incomplete, out-of-property or underfunded plans before OAuth', async t => {
    const { run, google } = await fixture(t);
    await run('NOT_AUTHORIZED', [], {}, []);
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles' }).format();
    for (const invalid of [
      { siteUrl: undefined }, { siteUrl: 'sc-domain:other.invalid' }, { inspectionUrl: siteUrl + '../page' },
      { feedpath: 'https://secret.example.invalid/blogger/map.xml' }, { extra: 'ignored?' },
      { endDate: '2026-06-04' }, { startDate: '2026-05-17' }, { endDate: '2099-01-01' },
      { endDate: today }, { endDate: '2026-06-31' }, { budget: 0 }, { budget: '19' },
    ]) await run('NOT_AUTHORIZED', [], invalid);
    await run('INSUFFICIENT_BUDGET', [], { budget: 18 });
    assert.deepEqual(google.tunnels, []);
  });

  test('offline comparison: no discovery or retries, empty is not zero, one-call probe cannot pass', async t => {
    const { run, google } = await fixture(t);
    const report = await run('PROBE_ONLY', [ai], { siteUrl: 'sc-domain:example.invalid', budget: 1 });
    assert.equal(report.property, 'domain');
    for (const body of [{}, { rows: [] }, total(0)]) await run('UNVERIFIED', [body]);
    await run('INCONCLUSIVE', [{ ...ai, metadata: { first_incomplete_date: endDate } }]);
    await run('INCONCLUSIVE', [{ ...ai, responseAggregationType: 'byPage' }]);
    await run('INVALID_RESPONSE', [{ ...ai, rows: [{ clicks: 0 }] }]);
    await run('ERROR', [{ error: { code: 403, message: token + feedpath } }]);
    assert.ok(google.requests.every(r => r.body.scope === 'generativeAi'));
    assert.equal(google.auth.length, google.requests.length);
  });

  test('offline comparison: fixed oracle, actual stdio, reordered rows and duplicate multiplicity', async t => {
    const { run, google } = await fixture(t);
    const report = await run('PASS', [
      ...totals, ...trio(details, page(second, first, first), page(first, second, first)),
      ...trio(page(first)), ...trio(map, { isPending: false, contents: map.contents, path: feedpath }),
      ...trio(inspection),
    ]);
    assert.match(report.build, /^[a-f0-9]{64}$/);
    assert.deepEqual(report.cases.map(item => item.id), ['probe', 'overall.total', 'generativeAi.total',
      'scopeIsolation', 'overall.detail', 'generativeAi.detail', 'sitemap', 'inspection']);
    assert.ok(report.cases.every(item => item.status === 'PASS'));
    assert.equal(report.cases.at(-1).fidelity, 'PASS');
    assert.equal(report.cases.at(-1).coreStatus, 'PASS');
    assert.equal(report.cases.at(-1).strictStatus, 'PASS');
    assert.equal(report.cases.at(-1).linkStatus, 'PASS');
    assert.equal(report.cases.at(-1).exception, undefined);
    assert.equal(google.auth.length, 2);
    const path = '/webmasters/v3/sites/https%3A%2F%2Fsecret.example.invalid%2Fblog%2F';
    const host = 'www.googleapis.com';
    const search = (scope, detail = false) => ({
      host, method: 'POST', path: path + '/searchAnalytics/query',
      body: { type: 'web', startDate, endDate, scope, startRow: 0, ...(detail
        ? { aggregationType: 'byPage', dimensions: ['date', 'page'], rowLimit: 100 }
        : { aggregationType: 'byProperty', rowLimit: 1 }) },
    });
    assert.deepEqual(google.requests, [
      search('generativeAi'), ...trio(search('overall')), ...trio(search('generativeAi')),
      ...trio(search('overall', true)), ...trio(search('generativeAi', true)),
      ...trio({ host, method: 'GET', path: path + '/sitemaps/' + encodeURIComponent(feedpath), body: null }),
      ...trio({ host: 'searchconsole.googleapis.com', method: 'POST', path: '/v1/urlInspection/index:inspect',
        body: { siteUrl, inspectionUrl, languageCode: 'en-US' } }),
    ]);
  });

  test('offline comparison: distinguish upstream drift, non-discriminating samples and impossible totals', async t => {
    const { run } = await fixture(t);
    const drift = await run('INCONCLUSIVE', [ai, ...trio(overall, ai, total(100))]);
    assert.deepEqual(drift.cases.at(-1).difference, { source: 'A-B', field: 'rowFields' });
    await run('INCONCLUSIVE', [ai, ...trio(overall), ...trio(overall)]);
    await run('PAUSED', [ai, ...trio(overall), ...trio(total(100))]);
    await run('UNVERIFIED', [...totals, ...trio(details), page()]);
    await run('INCONCLUSIVE', [...totals, page({ ...first, keys: ['2026-06-12', inspectionUrl] })]);
    await run('INCONCLUSIVE', [...totals, page({ ...first, keys: [startDate, 'https://other.invalid/'] })]);
    const full = Array.from({ length: 100 }, (_, i) => row(i));
    const tied = await run('INCONCLUSIVE', [...totals, ...trio(page(...full), page(...full.slice(0, -1), second))]);
    assert.equal(tied.cases.at(-1).difference.field, 'boundary');
  });

  test('offline comparison: stable A/B, no field, dimension, nested array or duplicate loss', async t => {
    const { run } = await fixture(t);
    for (const [sample, field] of [
      [page(first, second, second), 'rowFields'],
      [page(first, second), 'rows'],
      [page(first, first, { ...second, keys: second.keys.toReversed() }), 'rowFields'],
      [page(first, first, { ...second, unknown: null }), 'rowFields'],
      [{ ...details, metadata: { future: [null, 1] } }, 'metadata'],
      [{ ...details, responseAggregationType: 'byProperty' }, 'responseAggregationType'],
    ]) {
      const report = await run('FAIL', [...totals, ...trio(details, sample)]);
      assert.deepEqual(report.cases.at(-1).difference, { source: 'A-MCP', field });
    }
    const search = [...totals, ...trio(details), ...trio(page(first))];
    await run('FAIL', [...search, ...trio(map, { ...map, isPending: true })]);
    await run('FAIL', [...search, ...trio(map), ...trio(inspection, { inspectionResult: {} })]);
  });

  test('inspection approvals reject fragments; returned search fragments remain part of row identity', async t => {
    const { run } = await fixture(t);
    await run('NOT_AUTHORIZED', [], { inspectionUrl: inspectionUrl + '#fragment' });
    const fragment = page(row('first#fragment'));
    await run('PASS', [...totals, ...trio(fragment), ...trio(fragment), ...trio(map), ...trio(inspection)]);
    await run('FAIL', [...totals, ...trio(fragment, page(row('first#different')))]);
    await run('INCONCLUSIVE', [...totals, page({ ...first, keys: [startDate, 'https://else.invalid/#' + siteUrl] })]);
  });

  test('inspection only: distinct approval, one URL, no search, discovery or retry', async t => {
    const { run, google, file } = await fixture(t, true);
    for (const patch of [approval, { budget: 2 }, { budget: 4 }, { budget: '3' }, { siteUrl: undefined },
      { inspectionUrl: siteUrl + '../other' }, { siteUrl: 'sc-domain:other.invalid' }, { feedpath }]) {
      await run('NOT_AUTHORIZED', [], patch);
    }
    await run('NOT_AUTHORIZED', [], {}, ['--authorized', file]);
    await run('NOT_AUTHORIZED', [], {}, ['--authorized', file, '--inspection-only', '--extra']);
    assert.deepEqual(google.tunnels, []);
    const domain = 'sc-domain:example.invalid';
    const excluded = { inspectionResult: { indexStatusResult: { verdict: 'NEUTRAL', coverageState: 'Excluded' } } };
    const report = await run('PASS', trio(excluded), { siteUrl: domain });
    assert.equal(report.mode, 'inspection-only');
    assert.equal(report.cases.length, 1);
    assert.equal(report.cases[0].fidelity, 'PASS');
    assert.equal(report.cases[0].coreStatus, 'PASS');
    assert.deepEqual(report.cases[0].corePresent, ['verdict', 'coverageState']);
    assert.deepEqual(google.requests, trio({
      host: 'searchconsole.googleapis.com', method: 'POST', path: '/v1/urlInspection/index:inspect',
      body: { siteUrl: domain, inspectionUrl, languageCode: 'en-US' },
    }));
  });

  test('inspection: separate advisory drift, core drift and full comparison; hide private keys', async t => {
    const { run } = await fixture(t, true);
    const sample = (n, fields = {}) => ({ inspectionResult: {
      inspectionResultLink: link(n),
      indexStatusResult: { verdict: 'PASS', referringUrls: [siteUrl + n], [token]: n, ...fields },
    } });
    const advisory = trio(sample(1), sample(2), sample(3));
    const [item] = (await run('PASS', advisory)).cases;
    assert.deepEqual(item.differences['A-B'], ['referringUrls', 'inspectionResultLink', 'other']);
    assert.equal(item.coreStatus, 'PASS');
    assert.equal(item.fidelity, 'PASS');
    const change = await run('INCONCLUSIVE', [
      sample(1), sample(1, { googleCanonical: null }), sample(1, { googleCanonical: siteUrl, verdict: 'FAIL' }),
    ]);
    assert.equal(change.cases[0].fidelity, 'PASS');
    assert.equal(change.cases[0].coreStatus, 'INCONCLUSIVE');
    assert.deepEqual(change.cases[0].differences['A-MCP'], ['googleCanonical']);
    assert.deepEqual(change.cases[0].differences['MCP-B'], ['verdict', 'googleCanonical']);
    const full = await fixture(t);
    const strict = await full.run('INCONCLUSIVE', [...totals, ...trio(details), ...trio(page(first)),
      ...trio(map), ...advisory]);
    assert.equal(strict.cases.at(-1).coreStatus, 'PASS');
    assert.deepEqual(strict.cases.at(-1).differences, item.differences);
    const middle = await full.run('INCONCLUSIVE', [...totals, ...trio(details), ...trio(page(first)),
      ...trio(map), ...trio(sample(1), sample(2))]);
    assert.deepEqual(middle.cases.at(-1).differences['A-B'], []);
    assert.equal(middle.cases.at(-1).fidelity, 'PASS');
  });

  test('full v2: only the validated inspection report link can vary between calls', async t => {
    const { run } = await fixture(t);
    const domain = 'sc-domain:example.invalid';
    const bodies = [1, 2, 3].map(n => linked('private-' + n, domain));
    const report = await run('PASS', [...beforeInspection, ...bodies], { siteUrl: domain });
    const item = report.cases.at(-1);
    assert.equal(report.criteria, 'v2');
    assert.equal(item.strictStatus, 'INCONCLUSIVE');
    assert.equal(item.fidelity, 'PASS');
    assert.equal(item.linkStatus, 'PASS');
    assert.equal(item.exception, 'inspectionResult.inspectionResultLink');
    for (const pair of ['A-B', 'A-MCP', 'MCP-B']) assert.deepEqual(item.differences[pair], ['inspectionResultLink']);
    const middle = await run('PASS', [...beforeInspection, ...trio(inspection, linked('private-2'))]);
    assert.deepEqual(middle.cases.at(-1).differences['A-B'], []);
    for (const change of [
      data => { data.inspectionResultLink = 'private'; },
      data => { data.inspectionResult.indexStatusResult.inspectionResultLink = 'private'; },
      data => { data.inspectionResult.indexStatusResult.googleCanonical = inspectionUrl; },
      data => { data.inspectionResult.indexStatusResult.lastCrawlTime = '2026-06-05T03:45:00Z'; },
      data => { data.inspectionResult.indexStatusResult.userCanonical = null; },
      data => { data.inspectionResult.indexStatusResult.referringUrls = [inspectionUrl]; },
      data => { data.inspectionResult.richResultsResult = { [token]: 1 }; },
      data => { data.inspectionResult.indexStatusResult.extra = ['private']; },
    ]) {
      const changed = linked('private-2');
      change(changed);
      const other = await run('INCONCLUSIVE', [...beforeInspection, ...trio(inspection, changed)]);
      assert.equal(other.cases.at(-1).exception, undefined);
    }
  });

  test('full v2: check URL shape and parameter multiplicity independently for A, MCP and B', () => {
    for (const invalid of [
      link(1) + '&resource%5Fid=other', link(1) + '#fragment',
      link(1).replace('inspect?', 'inspect/?'), link(1).replace('google.com', 'google.com:444'),
      link(1).replace('search.google.com', 'other@search.google.com'),
      link(1).split('&id=')[0], link(''), link('%20'), link(1) + '&id=2',
    ]) {
      for (const i of [0, 1, 2]) {
        const records = [1, 2, 3].map(n => linked(n));
        records[i].inspectionResult.inspectionResultLink = invalid;
        assert.deepEqual(compareReportLinks(...records, siteUrl), {
          linkStatus: 'UNVERIFIED', sameWithoutLink: false,
        });
      }
    }
    const records = [1, 2, 3].map(n => linked(n));
    for (const r of records) r.inspectionResult.indexStatusResult.referringUrls = ['one', 'two'];
    records[2].inspectionResult.indexStatusResult.referringUrls.reverse();
    assert.deepEqual(compareReportLinks(...records, siteUrl), { linkStatus: 'PASS', sameWithoutLink: false });
  });

  test('full v2: absent, malformed and wrong-property report links never qualify', async t => {
    const { run } = await fixture(t);
    for (const value of [undefined, null, 42, '', link(1, 'sc-domain:other.invalid'),
      link(1) + '&resource_id=private', link(1).replace('https:', 'http:'),
      link(1).replace('google.com', 'google.com.evil.invalid')]) {
      const changed = linked('private-2');
      changed.inspectionResult.inspectionResultLink = value;
      const report = await run('INCONCLUSIVE', [...beforeInspection, ...trio(inspection, changed)]);
      assert.equal(report.cases.at(-1).linkStatus, 'UNVERIFIED');
      assert.equal(report.cases.at(-1).exception, undefined);
    }
    const missing = { inspectionResult: { indexStatusResult: { verdict: 'PASS' } } };
    await run('INCONCLUSIVE', [...beforeInspection, ...trio(missing)]);
  });

  test('full v2: changing or dropping the link in transit fails before direct B', async t => {
    const { run } = await fixture(t);
    for (const fault of ['rewriteLink', 'dropLink']) {
      const report = await run('FAIL', [...beforeInspection, inspection, linked('private-2')], {}, undefined, fault);
      assert.equal(report.calls, 18);
      assert.equal(report.cases.at(-1).fidelity, 'FAIL');
    }
  });

  test('inspection: server mutation, wrong request or replay cannot pass even when the oracle varies', async t => {
    const { run } = await fixture(t, true);
    for (const fault of ['mutate', 'replay', 'lateReplay', 'malformed', 'wrongRequest']) {
      const bodies = fault === 'wrongRequest' ? [inspection] : [inspection, inspection];
      const [item] = (await run('FAIL', bodies, {}, undefined, fault)).cases;
      assert.equal(item.fidelity, 'FAIL');
      assert.equal(item.coreStatus, 'UNVERIFIED');
    }
    const missing = await run('ERROR', [inspection, inspection], {}, undefined, 'noCapture');
    assert.equal(missing.cases[0].fidelity, 'UNVERIFIED');
    assert.deepEqual(missing.error, { stage: 'CAPTURE', code: 'MISSING_CAPTURE' });
  });

  test('inspection: missing verdict or upstream rejection never becomes success', async t => {
    const { run, google } = await fixture(t, true);
    const empty = { inspectionResult: { indexStatusResult: { [token]: 'private' } } };
    await run('UNVERIFIED', [empty]);
    await run('UNVERIFIED', [inspection, inspection, empty]);
    const denied = { error: { code: 429, message: token + inspectionUrl } };
    const first = await run('ERROR', [{ error: { code: 403, status: 'privateKeyName', message: token } }]);
    assert.deepEqual(first.error, { stage: 'DIRECT_A', code: 'PERMISSION_DENIED', httpStatus: 403 });
    const upstream = await run('ERROR', [inspection, denied]);
    assert.equal(upstream.cases[0].fidelity, 'UNVERIFIED');
    assert.deepEqual(upstream.error, { stage: 'MCP', code: 'RATE_LIMITED' });
    const driftUnavailable = await run('ERROR', [inspection, inspection, denied]);
    assert.equal(driftUnavailable.cases[0].fidelity, 'PASS');
    assert.deepEqual(driftUnavailable.error, { stage: 'DIRECT_B', code: 'RATE_LIMITED', httpStatus: 429 });
    google.env.GOOGLE_APPLICATION_CREDENTIALS = join(google.env.HOME, 'missing-private.json');
    const auth = await run('ERROR');
    assert.deepEqual(auth.error, { stage: 'DIRECT_A', code: 'AUTHENTICATION' });
  });
}
