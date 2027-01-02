import { getSystemErrorMap } from 'node:util';

// A token can look like an identifier. Only pass known system/transport codes.
const codes = new Set([
  ...Array.from(getSystemErrorMap().values(), ([code]) => code),
  'ENOTFOUND', 'ABORT_ERR', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

export function isCauseCode(value) {
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(value) && codes.has(value);
}
