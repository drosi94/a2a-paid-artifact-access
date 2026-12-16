// Client A. The handoff contains only what was visible before settlement.
import assert from 'node:assert/strict';
import { signedFetch } from './auth.mjs';
import { check } from './receipt.mjs';

export async function agree(origin, { signer, address, transport }) {
  const offer = await signedFetch(origin, { signer, address, path: '/offer' });
  assert.equal(offer.status, 200);
  const { receipt } = await offer.json();
  assert.deepEqual(check(receipt), []);
  const agreement = JSON.parse(Buffer.from(receipt.canonical_bytes, 'base64'));
  assert.equal(agreement.recipient, address);

  const read = await signedFetch(origin, {
    signer, address, method: 'POST', path: '/rpc',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { tenant: agreement.tenant, id: agreement.taskId } })
  });
  assert.equal(read.status, 200);
  const { jsonrpc, id, result } = await read.json();
  assert.equal(jsonrpc, '2.0');
  assert.equal(id, 1);
  assert.equal(result.id, agreement.taskId);
  assert.equal(result.status.state, 'TASK_STATE_COMPLETED');
  const artifact = result.artifacts.find(a => a.artifactId === agreement.artifactId);
  assert.equal(artifact.parts[0].url, transport.blobUrl(agreement.delivery.blobId));
  return {
    receiptId: receipt.id, metadataHash: receipt.metadata_hash, purchaseRef: agreement.purchaseRef,
    provider: agreement.provider, recipient: agreement.recipient
  };
}

export async function payOnce(origin, { signer, address }, anchor) {
  // The fixture commits the simulated payment and drops the socket before headers.
  await assert.rejects(signedFetch(origin, {
    signer, address, method: 'POST', path: '/settle', body: JSON.stringify({ purchaseRef: anchor.purchaseRef })
  }), error => ['UND_ERR_SOCKET', 'ECONNRESET'].includes(error.cause?.code));
}
