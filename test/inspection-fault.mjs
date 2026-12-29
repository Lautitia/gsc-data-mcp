// Faults apply only to the candidate child and only on the offline TLS fixture.
import { fileURLToPath } from 'node:url';
import { Gaxios } from 'gaxios';

const executable = fileURLToPath(new URL('../bin/gsc-data-mcp.mjs', import.meta.url));
if (process.argv[1] === executable && process.env.HTTPS_PROXY?.startsWith('http://127.0.0.1:')) {
  const fault = new URL(import.meta.url).search.slice(1);
  const { request, _defaultAdapter } = Gaxios.prototype;
  Gaxios.prototype.request = async function (options) {
    if (!String(options.url).endsWith('/urlInspection/index:inspect')) return request.call(this, options);
    if (fault === 'wrongRequest') options.data.languageCode = 'fr';
    if (fault === 'noCapture') this._defaultAdapter = _defaultAdapter;
    const result = await request.call(this, options);
    if (fault === 'mutate') delete result.data.inspectionResult.indexStatusResult.extra;
    if (fault === 'rewriteLink') result.data.inspectionResult.inspectionResultLink += 'changed';
    if (fault === 'dropLink') delete result.data.inspectionResult.inspectionResultLink;
    if (fault === 'replay') await request.call(this, options);
    if (fault === 'lateReplay') {
      process.stdin.once('end', () => { request.call(this, options).catch(() => {}); });
    }
    if (fault === 'malformed') {
      await request.call(this, { ...options, data: 'not-json' }).catch(() => {});
    }
    return result;
  };
}
