import test from 'node:test';
import assert from 'node:assert/strict';
import { parseResult, requireTool } from '../src/client.mjs';
import { prepare, tools } from '../src/tools.mjs';

const search = 'search_analytics';
const wrap = body => ({ content: [{ type: 'text', text: JSON.stringify(body) }] });
const meta = {
  requestedScope: 'generativeAi', startRow: 0, rowLimit: 1000, returnedRows: 0, limitReached: false,
};
const args = { scope: 'generativeAi' };

test('E03 reject unmarked data or inconsistent scope, offset, count and page hints', () => {
  const invalid = [{ rows: [] }, ...[
    { requestedScope: 'overall' }, { startRow: 1 }, { rowLimit: 10 },
    { returnedRows: 1 }, { limitReached: true },
  ].map(patch => ({ data: {}, meta: { ...meta, ...patch } }))];
  for (const body of invalid) {
    assert.throws(() => parseResult(search, args, wrap(body)), { code: 'SCOPE_MISMATCH' });
  }
});

test('E03 refuse an old tool or an offset that would disappear on the wire', () => {
  const legacy = [{ name: search, inputSchema: { properties: {} } }];
  assert.throws(() => requireTool(legacy, search, args), { code: 'SCOPE_MISMATCH' });
  assert.throws(() => requireTool(tools, search, { startRow: undefined }), { code: 'INVALID_ARGUMENT' });
});

test('E05 preserve absent, null, zero, nested and empty fields in both modes', () => {
  for (const data of [{}, { rows: null }, { rows: [], x: { y: [null, 0] } }]) {
    assert.deepEqual(parseResult(search, {}, wrap(data)), data);
    assert.deepEqual(parseResult(search, args, wrap({ data, meta })).data, data);
  }
});

test('E02 an explicit default filter operator is compatible with country-only calls', () => {
  const { body } = prepare(search, {
    siteUrl: 'sc-domain:example.com', startDate: '2026-11-01', endDate: '2026-11-01',
    countryFilter: 'USA', filterOperator: 'equals',
  });
  assert.deepEqual(body.dimensionFilterGroups[0].filters, [
    { dimension: 'country', operator: 'equals', expression: 'USA' },
  ]);
});
