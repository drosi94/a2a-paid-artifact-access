// Client A. The handoff contains only what was visible before settlement.
import assert from 'node:assert/strict';
import { signedFetch } from './auth.mjs';
import { b64, same, typedData, unb64 } from './payment.mjs';
import { check } from './receipt.mjs';

const dropped = error => ['UND_ERR_SOCKET', 'ECONNRESET'].includes(error.cause?.code);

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
    provider: agreement.provider, recipient: agreement.recipient,
    ...(agreement.payment && { payer: agreement.payment.payer, payment: agreement.payment })
  };
}

export async function payOnce(origin, { signer, address }, anchor) {
  // The fixture commits the simulated payment and drops the socket before headers.
  await assert.rejects(signedFetch(origin, {
    signer, address, method: 'POST', path: '/settle', body: JSON.stringify({ purchaseRef: anchor.purchaseRef })
  }), dropped);
}

// x402: ask, read PAYMENT-REQUIRED, sign the EIP-3009 authorization with the nonce the agreement names,
// send it in PAYMENT-SIGNATURE. The seller settles and drops the socket. `account` is the payer's viem account.
export async function payX402(origin, { signer, address, account }, anchor) {
  const path = '/purchases/' + anchor.purchaseRef, agreed = anchor.payment;
  const asked = await signedFetch(origin, { signer, address, path });
  assert.equal(asked.status, 402);
  const required = unb64(asked.headers.get('payment-required'));
  assert.equal(required.x402Version, 2);
  assert.equal(required.accepts.length, 1);
  const [accepted] = required.accepts;
  for (const field of ['scheme', 'network', 'asset', 'amount', 'payTo']) assert.equal(accepted[field], agreed[field], field);
  assert.equal(accepted.extra.assetTransferMethod, 'eip3009');
  assert.ok(same(agreed.payer, account.address), 'The agreement names another payer');

  const now = Math.floor(Date.now() / 1000), nonce = '0x' + anchor.metadataHash.slice('sha256:'.length);
  const authorization = {
    from: account.address, to: agreed.payTo, value: agreed.amount, validAfter: String(now - 600),
    validBefore: String(now + accepted.maxTimeoutSeconds), nonce
  };
  const chainId = Number(accepted.network.split(':')[1]);
  const signature = await account.signTypedData(typedData({ chainId, asset: accepted.asset, ...accepted.extra }, authorization));
  const payload = { x402Version: 2, resource: required.resource, accepted, payload: { signature, authorization } };
  const answered = await signedFetch(origin, { signer, address, path, headers: { 'PAYMENT-SIGNATURE': b64(payload) } })
    .catch(error => { if (dropped(error)) return null; throw error; });
  if (answered) {
    const header = answered.headers.get('payment-required');
    throw Object.assign(new Error(`Payment refused: HTTP ${answered.status}${header ? ' ' + unb64(header).error : ''}`), { refused: true });
  }
  return { network: accepted.network, asset: accepted.asset, amount: accepted.amount, payer: account.address, payTo: accepted.payTo, nonce };
}
