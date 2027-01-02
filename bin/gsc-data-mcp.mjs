#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { prepare, tools } from '../src/tools.mjs';
import { GscError, requestGoogle } from '../src/google.mjs';

const server = new Server({ name: 'gsc-data-mcp', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

function output(body, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(body) }], ...(isError && { isError }) };
}

server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
  const { name, arguments: args = {} } = params;
  try {
    const request = prepare(name, args);
    const data = await requestGoogle(request, signal);
    if (name !== 'search_analytics') return output(data);

    const { scope = 'overall', startRow = 0, rowLimit } = request.body;
    if (data.rows != null && (!Array.isArray(data.rows) || data.rows.length > rowLimit ||
        data.rows.some(row => !row || typeof row !== 'object' || Array.isArray(row)))) {
      throw new GscError('INVALID_RESPONSE', 'Invalid Search Analytics rows.', { attempts: 1 });
    }
    if (!Object.hasOwn(args, 'scope') && !Object.hasOwn(args, 'startRow')) return output(data);
    const returnedRows = data.rows?.length ?? 0;
    return output({ data, meta: {
      requestedScope: scope, startRow, rowLimit, returnedRows, limitReached: returnedRows === rowLimit,
    } });
  } catch (err) {
    if (err instanceof GscError) return output({ error: err.details }, true);
    if (err.code === 'INVALID_ARGUMENT' || err.code === 'UNKNOWN_TOOL') {
      return output({ error: { code: err.code, message: err.message, attempts: 0 } }, true);
    }
    return output({ error: { code: 'INTERNAL_ERROR', message: 'Could not execute tool.' } }, true);
  }
});

await server.connect(new StdioServerTransport());
