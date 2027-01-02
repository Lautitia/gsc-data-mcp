import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { isCauseCode } from './diagnostics.mjs';

const executable = fileURLToPath(new URL('../bin/gsc-data-mcp.mjs', import.meta.url));
const allowedEnv = [
  'GOOGLE_APPLICATION_CREDENTIALS', 'GSC_TIMEOUT_MS', 'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS',
  'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy',
];

function failure(code) {
  return Object.assign(new Error(code), { code });
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// A legacy MCP can silently strip unknown arguments. Check *before* using a call.
export function requireTool(tools, name, args) {
  const tool = tools.find(item => item.name === name);
  if (!tool) throw failure('UNKNOWN_TOOL');
  // JSON would silently drop undefined keys, potentially changing the query.
  if (!record(args) || Object.values(args).includes(undefined)) throw failure('INVALID_ARGUMENT');
  const fields = tool.inputSchema?.properties;
  if (name === 'search_analytics' &&
      ((Object.hasOwn(args, 'scope') && !fields?.scope?.enum?.includes(args.scope)) ||
       (Object.hasOwn(args, 'startRow') && !fields?.startRow))) {
    throw failure('SCOPE_MISMATCH');
  }
}

export function parseResult(name, args, result) {
  const content = result?.content;
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text') {
    throw failure('INVALID_RESPONSE');
  }
  let payload;
  try {
    payload = JSON.parse(content[0].text);
  } catch {
    throw failure('INVALID_RESPONSE');
  }
  if (!record(payload)) throw failure('INVALID_RESPONSE');
  if (result.isError) {
    const { code, attempts, causeCode } = payload.error ?? {};
    const error = failure(typeof code === 'string' && /^[A-Z_]{2,40}$/.test(code) ? code : 'UPSTREAM_ERROR');
    if (Number.isInteger(attempts) && attempts >= 0 && attempts <= 2) error.attempts = attempts;
    if (isCauseCode(causeCode)) error.causeCode = causeCode;
    throw error;
  }
  if (Object.hasOwn(payload, 'error')) throw failure('INVALID_RESPONSE');
  if (name !== 'search_analytics') return payload;

  const marked = Object.hasOwn(args, 'scope') || Object.hasOwn(args, 'startRow');
  if (marked && (!record(payload.data) || !record(payload.meta))) throw failure('SCOPE_MISMATCH');
  const data = marked ? payload.data : payload;
  if (Object.hasOwn(data, 'error') || (data.rows != null && !Array.isArray(data.rows))) {
    throw failure('INVALID_RESPONSE');
  }
  const count = data.rows?.length ?? 0;
  const limit = args.rowLimit ?? 1000;
  if (count > limit) throw failure('INVALID_RESPONSE');
  if (marked) {
    const expected = {
      requestedScope: args.scope ?? 'overall', startRow: args.startRow ?? 0,
      rowLimit: limit, returnedRows: count, limitReached: count === limit,
    };
    if (Object.entries(expected).some(([key, value]) => payload.meta[key] !== value)) {
      throw failure('SCOPE_MISMATCH');
    }
  }
  return payload;
}

export async function connectGsc() {
  const env = Object.fromEntries(allowedEnv.filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
  const transport = new StdioClientTransport({ command: process.execPath, args: [executable], env, stderr: 'ignore' });
  const client = new Client({ name: 'gsc-data-client', version: '0.1.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    return {
      async callTool(name, args = {}) {
        const input = structuredClone(args);
        requireTool(tools, name, input);
        const result = await client.callTool({ name, arguments: input }, undefined, {
          timeout: 60000 + (Number(env.GSC_TIMEOUT_MS) || 30000),
        }).catch(error => {
          throw failure(error?.code === ErrorCode.RequestTimeout ? 'TIMEOUT' : 'NETWORK_ERROR');
        });
        return parseResult(name, input, result);
      },
      close: () => client.close(),
    };
  } catch {
    await client.close();
    throw failure('CONNECTION_FAILED');
  }
}
