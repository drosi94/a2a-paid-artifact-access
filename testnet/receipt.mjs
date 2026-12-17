// AER-1 receipt layout as in interop/receipt.mjs, plus our own structural check.
import { createHash } from 'node:crypto';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const serialise = agreement => Buffer.from(JSON.stringify(agreement, null, 2) + '\n');

// Metadata keys in sorted order. This is the exact string that metadata_hash covers.
const metadata = r => JSON.stringify({
  created_at: r.created_at, id: r.id, output_hash: r.output_hash,
  provenance_class: r.provenance_class, receipt_schema_version: r.receipt_schema_version,
  tool: { name: r.tool.name, scope: r.tool.scope, version: r.tool.version }
});

export function receipt(bytes, id, createdAt) {
  const block = {
    created_at: createdAt, id, output_hash: 'sha256:' + sha256(bytes),
    provenance_class: 'EXECUTED BY STELLARFIRM FIXTURE', receipt_schema_version: '0.4',
    tool: { name: 'read_agreement', scope: 'synthetic', version: '1' }
  };
  return {
    ...block, canonical_bytes: bytes.toString('base64'),
    metadata_hash: 'sha256:' + sha256(JSON.stringify(block)), verification_status: 'verified'
  };
}

// Our own structure check, not a conformance claim. An empty list means it passed.
export function check(r) {
  const text = ['created_at', 'id', 'output_hash', 'provenance_class', 'receipt_schema_version',
    'canonical_bytes', 'metadata_hash', 'verification_status'];
  const errors = text.filter(k => typeof r?.[k] !== 'string').map(k => `${k} must be a string`);
  for (const k of ['name', 'scope', 'version']) {
    if (typeof r?.tool?.[k] !== 'string') errors.push(`tool.${k} must be a string`);
  }
  if (errors.length) return errors;
  const bytes = Buffer.from(r.canonical_bytes, 'base64');
  if (bytes.toString('base64') !== r.canonical_bytes) errors.push('canonical_bytes is not base64');
  if (r.output_hash !== 'sha256:' + sha256(bytes)) errors.push('output_hash does not match canonical_bytes');
  if (r.metadata_hash !== 'sha256:' + sha256(metadata(r))) errors.push('metadata_hash does not match the metadata');
  return errors;
}
