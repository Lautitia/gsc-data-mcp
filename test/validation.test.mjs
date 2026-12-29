import assert from 'node:assert/strict';
import test from 'node:test';
import { prepare, tools } from '../src/tools.mjs';

const siteUrl = 'sc-domain:example.com';
const dates = { startDate: '2026-05-18', endDate: '2026-05-18' };
const search = args => prepare('search_analytics', { siteUrl, ...dates, ...args }).body;
const invalid = { code: 'INVALID_ARGUMENT' };

test('input schemas keep explicit pagination and scope distinct from legacy calls', () => {
  for (const { inputSchema, annotations } of tools) {
    assert.equal(inputSchema.additionalProperties, false);
    assert.equal(annotations.readOnlyHint, true);
  }
  const { inputSchema } = tools.find(tool => tool.name === 'search_analytics');
  const { properties } = inputSchema;
  assert.deepEqual(inputSchema.required, ['siteUrl', 'startDate', 'endDate']);
  assert.equal(properties.dimensions.type, 'string');
  assert.equal(properties.startRow.type, 'integer');
  assert.deepEqual(properties.scope.enum, ['overall', 'generativeAi']);
  assert.ok(!Object.hasOwn(properties.scope, 'default') && !Object.hasOwn(properties.startRow, 'default'));
  assert.deepEqual(search({}), { ...dates, type: 'web', rowLimit: 1000 });
  assert.deepEqual(search({ startRow: 0 }), { ...dates, type: 'web', rowLimit: 1000, startRow: 0 });
});

test('unknown tools, keys and invalid inputs never echo private data', () => {
  const secret = 'private-example';
  for (const name of ['constructor', 'toString', '__proto__', secret]) {
    assert.throws(() => prepare(name, {}), { code: 'UNKNOWN_TOOL', message: 'Unknown tool.' });
  }
  for (const args of [{ [secret]: 1 }, { dimensions: secret }, { scope: secret }, { startDate: secret }]) {
    assert.throws(() => search(args), err => err.code === invalid.code && !err.message.includes(secret));
  }
  assert.throws(() => prepare('list_sites', { siteUrl }), invalid);
  assert.throws(() => prepare('list_sitemaps', {}), invalid);
  assert.throws(() => prepare('get_sitemap', { siteUrl }), invalid);
  assert.throws(() => prepare('index_inspect', { siteUrl }), invalid);
});

test('properties and sitemap paths stay exact, including existing escapes and query characters', () => {
  const siteUrl = 'http://Example.com:8080/%7Eblog/';
  const feedpath = 'https://cdn.example.org/index%2Fpart.xml?x=1+2&y=3';
  const base = 'https://www.googleapis.com/webmasters/v3/sites/http%3A%2F%2FExample.com%3A8080%2F%257Eblog%2F/sitemaps';
  assert.equal(prepare('get_sitemap', { siteUrl, feedpath }).url,
    base + '/https%3A%2F%2Fcdn.example.org%2Findex%252Fpart.xml%3Fx%3D1%2B2%26y%3D3');
  const url = new URL(prepare('list_sitemaps', { siteUrl, sitemapIndex: feedpath }).url);
  assert.deepEqual([...url.searchParams], [['sitemapIndex', feedpath]]);
  for (const siteUrl of ['example.com', 'sc-domain:', 'sc-domain:*.example.com', 'sc-domain:example.com/a/',
    'https://user:token@example.com/', 'https://example.com/a/%2e%2e/', ' https://example.com/']) {
    assert.throws(() => prepare('list_sitemaps', { siteUrl }), invalid);
  }
});

test('URL inspection enforces the domain or prefix boundary without rewriting either URL', () => {
  const inspect = (siteUrl, inspectionUrl) => prepare('index_inspect', { siteUrl, inspectionUrl }).body;
  const inspectionUrl = 'http://www.Example.com/path?utm=1';
  assert.deepEqual(inspect(siteUrl, inspectionUrl), { siteUrl, inspectionUrl, languageCode: 'en-US' });
  for (const url of ['https://notexample.com/', 'https://example.com.invalid/', 'https://name@example.com/',
    'file://example.com/', 'https://*.example.com/', '//example.com/']) {
    assert.throws(() => inspect(siteUrl, url), invalid);
  }
  const prefix = 'https://example.com/docs/';
  assert.equal(inspect(prefix, prefix + 'faq/').siteUrl, prefix);
  for (const url of ['http://example.com/docs/', 'https://example.com:8443/docs/', 'https://example.com/docs2/',
    'https://example.com/docs/%2E%2E/outside', 'https://www.example.com/docs/']) {
    assert.throws(() => inspect(prefix, url), invalid);
  }
  assert.throws(() => inspect('https://example.com/docs', prefix), invalid);
});

test('invalid filters and combinations are not silently removed', () => {
  for (const args of [
    { dimensions: 'query, query' }, { dimensions: 'date,' }, { dimensions: 'searchAppearance,date' },
    { dimensions: ['page'] }, { aggregationType: 'byNewsShowcasePanel' },
    { aggregationType: 'byProperty', pageFilter: '/path' }, { filterOperator: 'contains' },
    { queryFilter: '' }, { pageFilter: 'a'.repeat(4097) }, { regexFilter: '^x', queryFilter: 'x' },
    { countryFilter: 'US' }, { startDate: '2026-02-29' }, { endDate: '2026-05-17' },
    { scope: 'generativeAi', dimensions: 'searchAppearance' }, { startRow: Number.MAX_SAFE_INTEGER + 1 },
    { scopeRef: 'x' }, { verify: true }, { searchType: 'web' },
  ]) {
    assert.throws(() => search(args), invalid);
  }
});

test('overall regex stays a query filter even with a separate page operator', () => {
  const body = search({
    dimensions: ' date, page ', pageFilter: '/blog/', filterOperator: 'notContains', regexFilter: '(?i)^hello',
    countryFilter: 'usa', deviceFilter: 'TABLET',
  });
  assert.deepEqual(body.dimensions, ['date', 'page']);
  assert.deepEqual(body.dimensionFilterGroups, [{ groupType: 'and', filters: [
    { dimension: 'page', operator: 'notContains', expression: '/blog/' },
    { dimension: 'query', operator: 'includingRegex', expression: '(?i)^hello' },
    { dimension: 'country', operator: 'equals', expression: 'usa' },
    { dimension: 'device', operator: 'equals', expression: 'TABLET' },
  ] }]);
});

test('AI allows totals and page filters on its first day but never an earlier start', () => {
  const scope = 'generativeAi';
  assert.deepEqual(search({ scope }), { ...dates, type: 'web', scope, rowLimit: 1000 });
  assert.deepEqual(search({ scope, pageFilter: 'https://example.com/' }).dimensionFilterGroups,
    [{ groupType: 'and', filters: [{ dimension: 'page', operator: 'equals', expression: 'https://example.com/' }] }]);
  assert.throws(() => search({ scope, startDate: '2026-05-17' }), { ...invalid, message: /2026-05-18/ });
});
