// Each faulty server runs from a temporary copy, never the active checkout.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'gsc-mutants-'));
const server = 'bin/gsc-data-mcp.mjs';
const mutations = [
  // Omit fields only on the wire. Returning apparently correct metadata must not fool the oracle.
  ['E03', 'scope dropped', 'src/google.mjs', 'data: body,', 'data: { ...body, scope: undefined },'],
  ['E06', 'offset ignored', 'src/google.mjs', 'data: body,', 'data: { ...body, startRow: undefined },'],
  ['E08', 'retry a denied prefix as a domain', 'src/google.mjs', 'if (status === 401) credentials',
    `if (status === 403 && url.includes('https%3A')) {
      return requestGoogle({url: url.replace(/sites\\/[^/]+/, 'sites/sc-domain%3Aexample.com'), method, body}, signal);
    }
    if (status === 401) credentials`],
  ['E05', 'empty padded with zero', server, "if (name !== 'search_analytics')",
    "if (!data.rows?.length) data.rows = [{clicks:0, impressions:0}]; if (name !== 'search_analytics')"],
  ['E06', 'only first 50 rows returned', server, "if (name !== 'search_analytics')",
    "if (data.rows) data.rows = data.rows.slice(0,50); if (name !== 'search_analytics')"],
];

function run(pattern) {
  const result = spawnSync(process.execPath,
    ['--test', '--test-reporter=tap', '--test-name-pattern=' + pattern, 'test/offline.test.mjs'],
    { cwd: dir, encoding: 'utf8', timeout: 60000 });
  if (result.error) throw result.error;
  return result;
}

try {
  for (const folder of ['bin', 'src', 'test']) {
    await cp(join(root, folder), join(dir, folder), { recursive: true });
  }
  await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
  const control = run('^E0[3568] ');
  assert.equal(control.status, 0, control.stdout);
  for (const [id, label, file, find, replace] of mutations) {
    const original = await readFile(join(root, file), 'utf8');
    assert.equal(original.split(find).length, 2, 'Review mutation target: ' + label);
    const target = join(dir, file);
    await writeFile(target, original.replace(find, replace));
    const result = run('^' + id + ' ');
    await writeFile(target, original);
    // A crash, missing test, timeout, or unrelated failure does not count as detection.
    assert.equal(result.status, 1, label + ': expected failure');
    assert.match(result.stdout, new RegExp('not ok [0-9]+ - ' + id + ' '));
    assert.match(result.stdout, /ERR_ASSERTION/);
    assert.match(result.stdout, /# fail 1\b/);
    console.log(id + ' rejected: ' + label);
  }
} finally {
  await rm(dir, { force: true, recursive: true });
}
