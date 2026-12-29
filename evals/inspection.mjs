import { isDeepStrictEqual as equal } from 'node:util';

const core = ['verdict', 'coverageState', 'robotsTxtState', 'indexingState',
  'pageFetchState', 'googleCanonical', 'userCanonical', 'lastCrawlTime'];
const indexFields = [...core, 'crawledAs', 'sitemap', 'referringUrls'];
const reportFields = ['inspectionResultLink', 'ampResult', 'mobileUsabilityResult', 'richResultsResult'];
const record = value => value && typeof value === 'object' && !Array.isArray(value);

export function hasIndexEvidence(data) {
  const status = data?.inspectionResult?.indexStatusResult;
  return record(status) && ['PASS', 'FAIL', 'NEUTRAL'].includes(status.verdict);
}

function reportLinkMatches(report, siteUrl) {
  if (!record(report) || !Object.hasOwn(report, 'inspectionResultLink')) return false;
  const link = report.inspectionResultLink;
  if (typeof link !== 'string' || !link.startsWith('https://search.google.com/search-console/inspect?')
    || /[\s\x00-\x1f\x7f\\#]/.test(link)) return false;
  const { searchParams } = new URL(link);
  const resources = searchParams.getAll('resource_id');
  const ids = searchParams.getAll('id');
  return resources.length === 1 && resources[0] === siteUrl && ids.length === 1 && ids[0].trim().length > 0;
}

// This projection is only for comparison between calls. Never feed it to
// the same-call fidelity check, or derive acceptance from the redacted diff.
export function compareReportLinks(a, mcp, b, siteUrl) {
  const records = [a, mcp, b];
  if (!records.every(data => reportLinkMatches(data.inspectionResult, siteUrl))) {
    return { linkStatus: 'UNVERIFIED', sameWithoutLink: false };
  }
  const [left, middle, right] = records.map(data => {
    const { inspectionResultLink, ...inspectionResult } = data.inspectionResult;
    return { ...data, inspectionResult };
  });
  return { linkStatus: 'PASS', sameWithoutLink: equal(left, middle) && equal(left, right) };
}

function rest(obj, fields) {
  return Object.fromEntries(Object.entries(obj).filter(([key]) => !fields.includes(key)));
}

// Only constant field names may leave this function. Unknown keys can contain
// private data. Group them, but still compare their values and multiplicity.
function fields(data) {
  const report = record(data.inspectionResult) ? data.inspectionResult : {};
  const index = record(report.indexStatusResult) ? report.indexStatusResult : {};
  return {
    ...Object.fromEntries(indexFields.map(k => [k, index[k]])),
    ...Object.fromEntries(reportFields.map(k => [k, report[k]])),
    other: [rest(data, ['inspectionResult']), rest(report, [...reportFields, 'indexStatusResult']),
      rest(index, indexFields)],
  };
}

export function inspectDifferences(a, mcp, b) {
  const [left, middle, right] = [a, mcp, b].map(fields);
  const changes = (x, y) => Object.keys(x).filter(k => !equal(x[k], y[k]));
  const differences = {
    'A-B': changes(left, right),
    'A-MCP': changes(left, middle),
    'MCP-B': changes(middle, right),
  };
  const changed = Object.values(differences).flat();
  const corePresent = core.filter(k => [left, middle, right].every(obj =>
    typeof obj[k] === 'string' && obj[k].length > 0));
  const complete = [a, mcp, b].every(hasIndexEvidence);
  const coreStatus = !complete ? 'UNVERIFIED' :
    changed.some(k => core.includes(k)) ? 'INCONCLUSIVE' : 'PASS';
  return { coreStatus, corePresent, differences };
}
