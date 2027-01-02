import { domainToASCII } from 'node:url';
import { z } from 'zod';

const sites = 'https://www.googleapis.com/webmasters/v3/sites';
const inspect = 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect';
const domainPrefix = 'sc-domain:';
const hostname = z.hostname();

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' });
}

// Parse only for validation. Never serialize the parsed URL in place of a property ID.
function isHttpUrl(value) {
  if (!/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value) || /[\s\x00-\x1f\x7f\\]/.test(value)
      || !value.isWellFormed() || !URL.canParse(value)) return false;
  const { hostname: host } = new URL(value);
  return host.startsWith('[') || hostname.safeParse(host).success;
}

function isProperty(value) {
  if (value.startsWith(domainPrefix)) {
    const domain = value.slice(domainPrefix.length);
    return !/[\s/:?#@%\\]/.test(domain) && hostname.safeParse(domainToASCII(domain)).success;
  }
  return isHttpUrl(value) && !/[?#]/.test(value) && !/\/(?:\.|%2e){1,2}(?:\/|$)/i.test(value);
}

const siteUrl = z.string().refine(isProperty).describe(
  'Exact Search Console property, e.g. sc-domain:example.com or https://example.com/blog/.',
);
const httpUrl = z.string().refine(isHttpUrl);
const dimensionNames = ['date', 'page', 'country', 'device', 'query', 'searchAppearance'];
const expression = z.string().min(1).max(4096);
const searchSchema = z.strictObject({
  siteUrl,
  startDate: z.iso.date().describe('Inclusive start date (Pacific time).'),
  endDate: z.iso.date().describe('Inclusive end date (Pacific time).'),
  type: z.enum(['web', 'image', 'video', 'news']).default('web'),
  scope: z.enum(['overall', 'generativeAi']).optional().describe(
    'Overall (default) includes AI. generativeAi is web only, from 2026-05-18; no query or searchAppearance.',
  ),
  dimensions: z.string().transform(value => value.split(',').map(part => part.trim()))
    .pipe(z.array(z.enum(dimensionNames))).optional().describe(
      `Comma-separated, ordered: ${dimensionNames.join(', ')}. Use searchAppearance alone. Omit for totals.`,
    ),
  aggregationType: z.enum(['auto', 'byProperty', 'byPage']).optional()
    .describe('byProperty is incompatible with page grouping or filtering.'),
  rowLimit: z.int().min(1).max(25000).default(1000),
  startRow: z.int().nonnegative().optional().describe('Zero-based offset (default 0).'),
  pageFilter: expression.optional().describe('Page expression for filterOperator.'),
  queryFilter: expression.optional().describe('Query expression for filterOperator. Overall only.'),
  countryFilter: z.string().regex(/^[A-Za-z]{3}$/).optional().describe('ISO 3166-1 alpha-3 country code.'),
  deviceFilter: z.enum(['DESKTOP', 'MOBILE', 'TABLET']).optional(),
  filterOperator: z.enum(['equals', 'notEquals', 'contains', 'notContains', 'includingRegex', 'excludingRegex'])
    .optional().describe('Applies to pageFilter and queryFilter (default equals).'),
  regexFilter: expression.optional().describe('Query includingRegex (RE2); overall only, excludes queryFilter.'),
});

function searchRequest({ siteUrl, pageFilter, queryFilter, countryFilter, deviceFilter,
  filterOperator, regexFilter, ...body }) {
  const { startDate, endDate, dimensions = [], type, scope, aggregationType } = body;
  if (startDate > endDate) invalid('startDate must not be after endDate.');
  if (new Set(dimensions).size !== dimensions.length) invalid('Duplicate dimensions.');
  if (dimensions.includes('searchAppearance') && dimensions.length !== 1) {
    invalid('searchAppearance must be the only dimension.');
  }
  if (aggregationType === 'byProperty' && (dimensions.includes('page') || pageFilter)) {
    invalid('byProperty cannot be used with page grouping or filtering.');
  }
  if (queryFilter && regexFilter) invalid('queryFilter and regexFilter are mutually exclusive.');
  if (filterOperator && filterOperator !== 'equals' && !pageFilter && !queryFilter) {
    invalid('filterOperator requires pageFilter or queryFilter.');
  }
  if (scope === 'generativeAi') {
    if (type !== 'web') invalid('generativeAi requires web search.');
    if (startDate < '2026-05-18') invalid('generativeAi data starts on 2026-05-18.');
    if (queryFilter || regexFilter || dimensions.includes('query') || dimensions.includes('searchAppearance')) {
      invalid('generativeAi does not support query or searchAppearance.');
    }
  }

  const filters = [];
  function add(dimension, expression, operator = 'equals') {
    if (expression !== undefined) filters.push({ dimension, operator, expression });
  }
  add('page', pageFilter, filterOperator);
  add('query', queryFilter, filterOperator);
  add('query', regexFilter, 'includingRegex');
  add('country', countryFilter);
  add('device', deviceFilter);
  if (filters.length) body.dimensionFilterGroups = [{ groupType: 'and', filters }];
  return { method: 'POST', url: `${sites}/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, body };
}

function inspectRequest(body) {
  const { siteUrl, inspectionUrl } = body;
  const target = new URL(inspectionUrl);
  if (siteUrl.startsWith(domainPrefix)) {
    const domain = domainToASCII(siteUrl.slice(domainPrefix.length));
    if (target.hostname !== domain && !target.hostname.endsWith(`.${domain}`)) {
      invalid('inspectionUrl is outside the domain property.');
    }
  } else {
    if (!siteUrl.endsWith('/')) invalid('URL-prefix properties for index_inspect must end in /.');
    const prefix = new URL(siteUrl);
    if (target.origin !== prefix.origin || !target.pathname.startsWith(prefix.pathname)) {
      invalid('inspectionUrl is outside the URL-prefix property.');
    }
  }
  return { method: 'POST', url: inspect, body };
}

const registry = {
  list_sites: {
    description: 'List Search Console properties visible to the service account.',
    schema: z.strictObject({}),
    request: () => ({ method: 'GET', url: sites, retryDisconnect: true }),
  },
  search_analytics: {
    description: 'Read one page of Search Analytics. Explicit scope or startRow returns {data, meta}; otherwise raw JSON.',
    schema: searchSchema,
    request: searchRequest,
  },
  list_sitemaps: {
    description: 'List submitted sitemaps, optionally within a sitemap index.',
    schema: z.strictObject({ siteUrl, sitemapIndex: httpUrl.optional().describe('Sitemap index URL.') }),
    request({ siteUrl, sitemapIndex }) {
      const url = new URL(`${sites}/${encodeURIComponent(siteUrl)}/sitemaps`);
      if (sitemapIndex) url.searchParams.set('sitemapIndex', sitemapIndex);
      return { method: 'GET', url: url.href };
    },
  },
  get_sitemap: {
    description: 'Get one submitted sitemap.',
    schema: z.strictObject({ siteUrl, feedpath: httpUrl.describe('Full sitemap URL.') }),
    request({ siteUrl, feedpath }) {
      const url = `${sites}/${encodeURIComponent(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`;
      return { method: 'GET', url };
    },
  },
  index_inspect: {
    description: 'Inspect the Google index record for a URL, not the live page.',
    schema: z.strictObject({
      siteUrl,
      inspectionUrl: httpUrl.describe('URL within the property. URL-prefix siteUrl must end in /.'),
      languageCode: z.string().regex(/^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/).default('en-US')
        .describe('BCP-47 language tag for translated issue messages.'),
    }),
    request: inspectRequest,
  },
};

export const tools = Object.entries(registry).map(([name, { description, schema }]) => ({
  name,
  description,
  inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}));

export function prepare(name, args = {}) {
  if (typeof name !== 'string' || !Object.hasOwn(registry, name)) {
    throw Object.assign(new Error('Unknown tool.'), { code: 'UNKNOWN_TOOL' });
  }
  const { schema, request } = registry[name];
  const result = schema.safeParse(args);
  if (!result.success) {
    // Zod messages can include private input values and unexpected argument names.
    const issue = result.error.issues[0];
    if (issue.code === 'unrecognized_keys') invalid('Unexpected argument.');
    const field = issue.path[0];
    invalid(Object.hasOwn(schema.shape, field) ? `Invalid or missing ${field}.` : 'Invalid arguments.');
  }
  return request(result.data);
}
