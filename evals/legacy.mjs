// Reproduce the historical failures against an explicitly supplied, trusted
// installation. Never use a configured Google credential or remote endpoint.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

if (!process.argv[2]) throw Error('Usage: npm run baseline -- /path/to/node_modules/mcp-server-gsc');
const root = resolve(process.argv[2]);
const pkg = JSON.parse(await readFile(resolve(root, 'package.json')));
assert.equal(pkg.name, 'mcp-server-gsc');
assert.equal(pkg.version, '0.3.0');
const snapshot = JSON.parse(await readFile(new URL('./legacy.json', import.meta.url)));
const client = new Client({ name: 'baseline', version: '1' });
const mock = `
  import net from 'node:net';
  net.Socket.prototype.connect = () => {throw Error('Offline baseline only')};
  const {SearchConsoleService} = await import(${JSON.stringify(pathToFileURL(resolve(root,'dist/search-console.js')).href)});
  const calls = [];
  SearchConsoleService.prototype.getWebmasters = async () => ({
    searchanalytics: {query: async ({siteUrl, requestBody}) => {
      calls.push({siteUrl, requestBody});
      if (calls.length === 2) throw Error('Permission denied');
      return { data: { calls, rows: [{keys:['example'], clicks:0, impressions:4, ctr:0}] } };
    }}
  });
  await import(${JSON.stringify(pathToFileURL(resolve(root,'dist/index.js')).href)});
`;
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--input-type=module', '-e', mock],
    env: {GOOGLE_APPLICATION_CREDENTIALS: '/nonexistent/baseline'}, stderr: 'ignore',
  }));
  const {tools} = await client.listTools();
  assert.deepEqual(Object.fromEntries(tools.map(t => [t.name, Object.keys(t.inputSchema.properties)])), snapshot.tools);
  async function query(args) {
    const result = await client.callTool({name:'search_analytics', arguments:args});
    return JSON.parse(result.content[0].text);
  }
  const first = await query(snapshot.example.input);
  assert.deepEqual(first.calls[0], snapshot.example.sent);
  assert.deepEqual(first.rows, snapshot.example.rows);
  const second = await query({...snapshot.example.input, scope:'generativeAi', startRow:20});
  assert.deepEqual(second.calls.slice(1).map(c => c.siteUrl), ['https://example.com/blog/', 'sc-domain:example.com']);
  assert.equal('scope' in second.calls[1].requestBody, false);
  assert.equal('startRow' in second.calls[1].requestBody, false);
  console.log('0.3.0: old contract confirmed; reproduced scope loss, offset loss, and property substitution.');
} finally {
  await client.close();
}
