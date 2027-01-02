// Manual, read-only acceptance. Never enumerate properties or discover a wider sample.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { domainToASCII, pathToFileURL } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import { z } from 'zod';
import { GscError, requestGoogle } from '../src/google.mjs';
import { connectObserved } from './inspection-capture.mjs';
import { compareReportLinks, hasIndexEvidence, inspectDifferences } from './inspection.mjs';

const approval = z.strictObject({
  siteUrl: z.string(), startDate: z.iso.date(), endDate: z.iso.date(),
  feedpath: z.string(), inspectionUrl: z.string(), budget: z.int().positive(),
});
const inspectionApproval = z.strictObject({
  siteUrl: z.string(), inspectionUrl: z.string(), budget: z.literal(3),
});
const domainPrefix = 'sc-domain:';
const hostname = z.hostname();
const date = z.iso.date();
const diagnosticCodes = new Set(['AUTHENTICATION', 'PERMISSION_DENIED', 'QUOTA_EXCEEDED',
  'RATE_LIMITED', 'UPSTREAM_ERROR', 'NETWORK_ERROR', 'TIMEOUT', 'CONNECTION_FAILED',
  'INVALID_ARGUMENT', 'UNKNOWN_TOOL', 'INVALID_RESPONSE', 'SCOPE_MISMATCH', 'INTERNAL_ERROR']);

function diagnostic(stage, error) {
  const direct = error instanceof GscError;
  const code = direct ? error.details.code : error?.code;
  const status = direct ? error.details.status : undefined;
  return {
    stage, code: diagnosticCodes.has(code) ? code : 'UNKNOWN',
    ...(Number.isInteger(status) && status >= 100 && status <= 599 && { httpStatus: status }),
  };
}

function httpUrl(value) {
  if (!/^https?:\/\/[^/?#@]+(?:[/?]|$)/i.test(value) || /[\s\x00-\x1f\x7f\\#]/.test(value)
      || /\/(?:\.|%2e){1,2}(?:\/|\?|$)/i.test(value) || !value.isWellFormed()) throw new Error();
  const url = new URL(value);
  if (!hostname.safeParse(url.hostname).success) throw new Error();
  return url;
}

function inProperty(siteUrl, address) {
  const url = httpUrl(address);
  if (siteUrl.startsWith(domainPrefix)) {
    const raw = siteUrl.slice(domainPrefix.length);
    const domain = domainToASCII(raw);
    return !/[\s/:?#@%\\]/.test(raw) && hostname.safeParse(domain).success &&
      (url.hostname === domain || url.hostname.endsWith('.' + domain));
  }
  const prefix = httpUrl(siteUrl);
  return siteUrl.endsWith('/') && !siteUrl.includes('?') &&
    url.origin === prefix.origin && url.pathname.startsWith(prefix.pathname);
}

function pageInProperty(siteUrl, page) {
  if (typeof page !== 'string') return false;
  try {
    // A fragment cannot change the property. Retain it in the original row
    // for the subsequent exact comparison, never allow it in approval URLs.
    return inProperty(siteUrl, page.split('#', 1)[0]);
  } catch {
    return false;
  }
}

function validate({ siteUrl, feedpath, inspectionUrl, startDate, endDate }, inspectionOnly) {
  if (!inProperty(siteUrl, inspectionUrl)) throw new Error();
  const property = siteUrl.startsWith(domainPrefix) ? 'domain' : 'url-prefix';
  if (inspectionOnly) return property;
  const pacific = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const { year, month, day } = Object.fromEntries(pacific.formatToParts().map(p => [p.type, p.value]));
  if (startDate < '2026-05-18' || startDate > endDate || endDate >= [year, month, day].join('-') ||
      !inProperty(siteUrl, feedpath)) throw new Error();
  return property;
}

async function fingerprint() {
  const hash = createHash('sha256');
  for (const file of ['package-lock.json', 'bin/gsc-data-mcp.mjs', 'src/tools.mjs', 'src/google.mjs',
    'src/client.mjs', 'src/diagnostics.mjs', 'evals/compare.mjs', 'evals/inspection.mjs',
    'evals/inspection-capture.mjs']) {
    hash.update(await readFile(new URL('../' + file, import.meta.url))).update('\0');
  }
  return hash.digest('hex');
}

// Fixed independent HTTP expectations. Only these public parameters enter the report.
function casesFor({ siteUrl, startDate, endDate, feedpath, inspectionUrl }, inspectionOnly) {
  const inspection = {
    id: 'inspection', tool: 'index_inspect', args: { siteUrl, inspectionUrl, languageCode: 'en-US' },
    direct: { url: 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect',
      method: 'POST', body: { siteUrl, inspectionUrl, languageCode: 'en-US' } },
  };
  if (inspectionOnly) return [inspection];
  const base = 'https://www.googleapis.com/webmasters/v3/sites/' + encodeURIComponent(siteUrl);
  function search(scope, detail) {
    const params = {
      type: 'web', scope, startRow: 0, rowLimit: detail ? 100 : 1,
      aggregationType: detail ? 'byPage' : 'byProperty',
      ...(detail && { dimensions: ['date', 'page'] }),
    };
    const body = { startDate, endDate, ...params };
    return {
      id: scope + (detail ? '.detail' : '.total'), params,
      direct: { url: base + '/searchAnalytics/query', method: 'POST', body },
      tool: 'search_analytics', args: { siteUrl, ...body, ...(detail && { dimensions: 'date,page' }) },
    };
  }
  return [
    search('overall', false), search('generativeAi', false),
    search('overall', true), search('generativeAi', true),
    {
      id: 'sitemap', tool: 'get_sitemap', args: { siteUrl, feedpath },
      direct: { url: base + '/sitemaps/' + encodeURIComponent(feedpath), method: 'GET' },
    },
    inspection,
  ];
}

// Only top-level analytics rows are unordered. Consume each exact occurrence once.
function difference(a, b, params) {
  if (equal(a, b)) return;
  if (!params) return 'body';
  const { rows: left, ...aRest } = a, { rows: right, ...bRest } = b;
  if (!equal(aRest, bRest)) {
    for (const name of ['metadata', 'responseAggregationType']) {
      if (!equal(a[name], b[name])) return name;
    }
    return 'fields';
  }
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return 'rows';
  const extra = right.slice();
  const missing = left.filter(row => {
    const i = extra.findIndex(item => equal(item, row));
    if (i === -1) return true;
    extra.splice(i, 1);
    return false;
  });
  if (!missing.length) return;
  // Do not excuse a change to a known key, a duplicate count, or a non-boundary row.
  if (params.dimensions && left.length === params.rowLimit) {
    const edge = left.at(-1);
    const atEdge = row => row?.keys?.[0] === edge.keys[0] && row.clicks === edge.clicks;
    const replaced = (rows, others) => rows.every(row =>
      atEdge(row) && !others.some(other => equal(row.keys, other?.keys)));
    if (Number.isFinite(edge.clicks) && replaced(missing, right) && replaced(extra, left)) return 'boundary';
  }
  return 'rowFields';
}

function evidence(data, { params, args, tool }) {
  if (tool === 'get_sitemap') return data.path === args.feedpath ? 'PASS' : 'INCONCLUSIVE';
  if (tool === 'index_inspect') return hasIndexEvidence(data) ? 'PASS' : 'UNVERIFIED';
  const { rows, metadata } = data;
  if (rows == null || rows.length === 0) return 'UNVERIFIED';
  const incomplete = metadata?.first_incomplete_date ?? metadata?.firstIncompleteDate;
  if (data.responseAggregationType !== params.aggregationType ||
      (incomplete != null && incomplete <= args.endDate)) return 'INCONCLUSIVE';
  if (!Array.isArray(rows) || rows.length > params.rowLimit || rows.some(row =>
    !Number.isFinite(row?.impressions) || row.impressions < 0)) return 'INVALID_RESPONSE';
  if (!params.dimensions) {
    if (rows[0].keys != null && !equal(rows[0].keys, [])) return 'INCONCLUSIVE';
    return params.scope === 'generativeAi' && rows[0].impressions === 0 ? 'UNVERIFIED' : 'PASS';
  }
  for (const { keys } of rows) {
    if (!Array.isArray(keys) || keys.length !== 2 || !date.safeParse(keys[0]).success ||
        keys[0] < args.startDate || keys[0] > args.endDate || !pageInProperty(args.siteUrl, keys[1])) {
      return 'INCONCLUSIVE';
    }
  }
  return 'PASS';
}

async function run(input, report, inspectionOnly) {
  const plans = casesFor(input, inspectionOnly);
  if (!inspectionOnly && input.budget !== 1 && input.budget < 1 + 3 * plans.length) return 'INSUFFICIENT_BUDGET';
  let client;
  let stage = 'PROBE';
  const record = (id, params) => {
    const item = { id, params, status: 'ERROR' };
    report.cases.push(item);
    return item;
  };
  const direct = plan => {
    report.calls++;
    return requestGoogle(plan.direct, new AbortController().signal);
  };
  try {
    if (!inspectionOnly) {
      const sample = plans.find(plan => plan.id === 'generativeAi.total');
      const probe = record('probe', sample.params);
      probe.status = evidence(await direct(sample), sample);
      if (probe.status !== 'PASS') return probe.status;
      if (input.budget === 1) return 'PROBE_ONLY';
    }

    stage = 'CONNECT';
    client = await connectObserved(plans);
    let overall;
    for (const plan of plans) {
      const item = record(plan.id, plan.params);
      const inspection = plan.id === 'inspection';
      if (inspection) Object.assign(item, { fidelity: 'UNVERIFIED', coreStatus: 'UNVERIFIED' });
      stage = 'DIRECT_A';
      const a = await direct(plan);
      item.status = evidence(a, plan);
      if (item.status !== 'PASS') return item.status;
      item.status = 'ERROR';
      stage = 'MCP';
      report.calls++;
      let result;
      try {
        result = await client.callTool(plan.tool, plan.args);
      } catch (error) {
        if (!inspection) throw error;
        // A rejected upstream call has no oracle. Losing a valid response
        // already observed in the child is a fidelity failure instead.
        report.error = diagnostic(stage, error);
        item.fidelity = await client.fidelity();
        if (item.fidelity === 'FAIL') item.status = 'FAIL';
        return item.status;
      }
      stage = 'CAPTURE';
      if (inspection) item.fidelity = await client.fidelity(result);
      if (inspection && item.fidelity !== 'PASS') {
        if (item.fidelity === 'UNVERIFIED') report.error = { stage, code: 'MISSING_CAPTURE' };
        item.status = item.fidelity === 'FAIL' ? 'FAIL' : 'ERROR';
        return item.status;
      }
      stage = 'DIRECT_B';
      const b = await direct(plan);
      stage = 'COMPARE';
      if (inspection) {
        Object.assign(item, inspectDifferences(a, result, b));
        if (inspectionOnly) {
          item.status = item.coreStatus;
          return item.status;
        }
      }
      const drift = difference(a, b, plan.params);
      const mismatch = difference(a, plan.params ? result.data : result, plan.params);
      item.status = 'PASS';
      if (drift || mismatch) {
        // With three usable inspection records and verified same-call fidelity,
        // even an isolated change in the middle record came from upstream.
        const upstream = inspection && item.coreStatus !== 'UNVERIFIED';
        item.status = drift || upstream || mismatch === 'boundary' ? 'INCONCLUSIVE' : 'FAIL';
      }
      if (inspection) {
        const { linkStatus, sameWithoutLink } = compareReportLinks(a, result, b, input.siteUrl);
        item.strictStatus = item.status;
        item.linkStatus = linkStatus;
        if (item.strictStatus === 'PASS' && linkStatus !== 'PASS') item.status = 'INCONCLUSIVE';
        if (item.strictStatus === 'INCONCLUSIVE' && item.coreStatus === 'PASS'
            && item.fidelity === 'PASS' && sameWithoutLink) {
          item.exception = 'inspectionResult.inspectionResultLink';
          item.status = 'PASS';
        }
      }
      if (item.status !== 'PASS') {
        if (drift || mismatch) item.difference = { source: drift ? 'A-B' : 'A-MCP', field: drift ?? mismatch };
        return item.status;
      }
      if (plan.id === 'overall.total') overall = a.rows[0].impressions;
      if (plan.id === 'generativeAi.total') {
        const ai = a.rows[0].impressions;
        const isolation = record('scopeIsolation');
        isolation.status = ai > overall ? 'PAUSED' : ai === overall ? 'INCONCLUSIVE' : 'PASS';
        if (isolation.status !== 'PASS') return isolation.status;
      }
    }
    return 'PASS';
  } catch (error) {
    report.error = diagnostic(stage, error);
    return 'ERROR';
  } finally {
    await client?.close();
  }
}

async function compare([flag, file, mode, ...extra]) {
  const report = { status: 'NOT_AUTHORIZED', calls: 0, cases: [] };
  const inspectionOnly = mode === '--inspection-only';
  if (flag !== '--authorized' || !file || (mode !== undefined && !inspectionOnly) || extra.length) return report;
  try {
    const schema = inspectionOnly ? inspectionApproval : approval;
    const input = schema.parse(JSON.parse(await readFile(file, 'utf8')));
    report.property = validate(input, inspectionOnly);
    if (inspectionOnly) report.mode = 'inspection-only';
    else if (input.budget >= 19) report.criteria = 'v2';
    report.budget = input.budget;
    report.status = 'ERROR';
    report.build = await fingerprint();
    report.status = await run(input, report, inspectionOnly);
  } catch {
    // Neither parser errors nor upstream exceptions are safe for a public report.
  }
  return report;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const report = await compare(process.argv.slice(2));
  console.log(JSON.stringify(report));
  if (report.status !== 'PASS') process.exitCode = 1;
}
