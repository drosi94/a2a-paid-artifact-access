// Synthetic vectors for the Python verifier. No network, settlement or key service.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const report = await readFile(new URL('report.txt', import.meta.url));
const original = await readFile(new URL('agreement.json', import.meta.url));
const agreement = JSON.parse(original);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
assert.equal(sha256(report), agreement.sha256);

// The tool returns the pre-payment agreement. The report stays outside canonical_bytes.
// Fixed ASCII metadata keys are listed in the sort order in draft-26 section 3.1.
function receipt(bytes, id = '68b5ad5d-f58f-48ae-ad94-d2f45bf48321') {
  const block = {
    created_at: '2030-01-01T00:00:00Z',
    id,
    output_hash: 'sha256:' + sha256(bytes),
    provenance_class: 'EXECUTED BY STELLARFIRM FIXTURE',
    receipt_schema_version: '0.4',
    tool: { name: 'read_agreement', scope: 'synthetic', version: '1' }
  };
  return {
    ...block,
    canonical_bytes: bytes.toString('base64'),
    metadata_hash: 'sha256:' + sha256(JSON.stringify(block)),
    verification_status: 'verified'
  };
}

// A different valid encryption under the same test key can decrypt successfully.
// Only compare plaintext after GCM authentication has finished.
const key = randomBytes(32);
function encrypt(bytes) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return { iv, body, tag: cipher.getAuthTag() };
}

function decrypt({ iv, body, tag }) {
  const cipher = createDecipheriv('aes-256-gcm', key, iv);
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(body), cipher.final()]);
}

const agreed = receipt(original);
const replacement = Buffer.from('Replacement report\n');
const replaced = receipt(Buffer.from(JSON.stringify({
  ...agreement, sha256: sha256(replacement)
}, null, 2) + '\n'));
const encrypted = encrypt(report);
const damaged = { ...encrypted, body: encrypted.body.subarray(1) };
assert.throws(() => decrypt(damaged), /authenticate/i);

function vector(name, record, encryptedFile) {
  const plaintext = decrypt(encryptedFile);
  return { name, record, recovered: plaintext.toString('base64') };
}

const swapped = encrypt(replacement);
const vectors = [
  vector('original', agreed, encrypted),
  vector('swapped-file', agreed, swapped),
  vector('missing-final-lf', agreed, encrypt(report.subarray(0, -1))),
  vector('changed-output', { ...agreed, canonical_bytes: replaced.canonical_bytes }, swapped),
  vector('changed-metadata', { ...agreed, tool: { ...agreed.tool, scope: 'other' } }, encrypted),
  vector('different-id', receipt(original, '6c0b133b-090a-49e1-9af0-58d26dafb180'), encrypted),
  vector('rehashed-receipt-and-file', replaced, swapped)
];

console.log(JSON.stringify({ damagedCiphertext: 'authentication-failed', vectors }));
