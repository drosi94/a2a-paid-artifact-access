// Client B, run as `node testnet/client-b.mjs`: one JSON object on stdin, one on stdout.
// It has its own device key. It never sees key A, the file, the agreement or the settlement response.
// With `payment` ({ network, asset, rpc, payer }) it also asks the chain, knowing only the payer ADDRESS.
import { Ed25519Keypair, Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { signedFetch } from './auth.mjs';
import { chainReads, nonceOf, same } from './payment.mjs';
import { check, sha256 } from './receipt.mjs';
import { makeTransport } from './transport.mjs';

// What the chain says, from the payer address and the nonce the presented receipt implies. The seller is not asked.
async function chainCheck(agreement, receipt, { network, asset, rpc, payer }, testnet) {
  const terms = agreement.payment, nonce = nonceOf(receipt), result = { status: 'terms-mismatch', nonce };
  if (!terms || terms.network !== network || !same(terms.asset, asset) || !same(terms.payer, payer)) return result;
  const reads = chainReads({ rpc, asset, testnet });
  if (!await reads.authorizationState(payer, nonce)) return { ...result, status: 'unbound' };
  const found = await reads.findSettlement(payer, nonce);
  if (!found) return result;
  const paid = found.status === 'success' && found.transfers.some(t =>
    same(t.from, payer) && same(t.to, terms.payTo) && t.value === BigInt(terms.amount));
  return { ...result, status: paid ? 'settled' : 'terms-mismatch', transaction: found.transaction, blockNumber: found.blockNumber };
}

async function recover({ origin, purchaseRef, anchor, buyer, secretKey, signAs, config, payment }) {
  const transport = makeTransport(config);
  const device = Ed25519Keypair.fromSecretKey(secretKey);
  const multisig = MultiSigPublicKey.fromPublicKeys({
    threshold: buyer.threshold,
    publicKeys: buyer.publicKeys.map(key => ({ publicKey: new Ed25519PublicKey(key), weight: 1 }))
  });
  if (multisig.toSuiAddress() !== buyer.address) throw new Error('Buyer descriptor does not match its address');
  // 'self' signs as the device key's own address: a control that must be refused.
  const who = signAs === 'self'
    ? { signer: device, address: device.toSuiAddress() }
    : { signer: multisig.getSigner(device), address: buyer.address };
  const out = {};
  const done = outcome => ({ outcome, ...out });

  const purchase = await signedFetch(origin, { ...who, path: '/purchases/' + purchaseRef });
  if ([401, 403, 404].includes(purchase.status)) return { outcome: 'denied' };
  if (purchase.status !== 200) throw new Error('Purchase lookup failed: HTTP ' + purchase.status);
  const { receipt } = await purchase.json();
  const errors = check(receipt);
  if (errors.length) return { outcome: 'invalid-receipt', structure: 'failed', errors };
  out.structure = 'passed';
  out.id_verdict = !anchor ? 'unanchored' : receipt.id === anchor.receiptId ? 'matched' : 'mismatched';
  out.receiptId = receipt.id;
  out.metadataHash = receipt.metadata_hash;

  const agreement = JSON.parse(Buffer.from(receipt.canonical_bytes, 'base64'));
  if (agreement.recipient !== buyer.address || agreement.purchaseRef !== purchaseRef) return done('recipient-mismatch');
  const { blobId, ciphertextSha256 } = agreement.delivery;
  out.blobId = blobId;

  const task = await signedFetch(origin, {
    ...who, method: 'POST', path: '/rpc',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { tenant: agreement.tenant, id: agreement.taskId } })
  });
  if (task.status !== 200) throw new Error('Task read failed: HTTP ' + task.status);
  const reply = await task.json();
  if (reply.jsonrpc !== '2.0' || reply.id !== 1) throw new Error('Unexpected RPC response');
  if (reply.error) {
    if (reply.error.code !== -32001) throw new Error('Unexpected task error');
    out.task = 'missing';
  } else {
    out.task = 'found';
    const [artifact] = reply.result.artifacts, [part] = artifact.parts;
    if (reply.result.id !== agreement.taskId || reply.result.status.state !== 'TASK_STATE_COMPLETED' ||
        artifact.artifactId !== agreement.artifactId || part.url !== transport.blobUrl(blobId)) {
      throw new Error('Task does not match the presented agreement');
    }
  }

  // From the storage service, not from the seller.
  const ciphertext = await transport.read(blobId);
  out.ciphertextSha256 = sha256(ciphertext);
  if (out.ciphertextSha256 !== ciphertextSha256) return done('ciphertext-mismatch');

  const plaintext = await transport.decrypt({ bytes: ciphertext, ...who });
  if (!plaintext) return done('key-denied');
  out.sha256 = sha256(plaintext);
  out.matches_presented_agreement = out.sha256 === agreement.sha256;
  // Kept even on a mismatch: the bundle needs the replacement bytes as evidence.
  out.recovered = plaintext.toString('base64');

  if (payment) out.payment = await chainCheck(agreement, receipt, payment, config.mode === 'testnet');

  if (out.id_verdict === 'mismatched') return done('wrong-id');
  if (anchor && receipt.metadata_hash !== anchor.metadataHash) return done('commitment-mismatch');
  if (!out.matches_presented_agreement) return done('digest-mismatch');
  if (out.payment && out.payment.status !== 'settled') return done(out.payment.status === 'unbound' ? 'payment-unbound' : 'payment-mismatch');
  return done(anchor ? 'verified' : 'unanchored');
}

let text = '';
for await (const chunk of process.stdin) text += chunk;
console.log(JSON.stringify(await recover(JSON.parse(text))));
