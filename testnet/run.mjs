// Orchestrator: node testnet/run.mjs [--testnet] [--payment simulated|x402] [--out <dir>]
//   [--key <path>] [--rpc <url>] [--facilitator <url>] [--pay-to <0x address>]   (the last four are for x402)
// Only the harness sees the seller's test controls and holds key A and the unrelated key.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { isAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { signedFetch } from './auth.mjs';
import { agree, payOnce, payX402 } from './client-a.mjs';
import { confirm, preflight } from './guard.mjs';
import { AMOUNT, KEY_FILE, checkVerifyConstants, chainFor, nonceOf } from './payment.mjs';
import { sha256 } from './receipt.mjs';
import { start } from './seller.mjs';

const args = process.argv.slice(2);
const testnet = args.includes('--testnet');
const arg = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const dir = resolve(arg('--out') ?? fileURLToPath(new URL('./out', import.meta.url)));
const usage = reason => { process.stderr.write(reason + '\n'); process.exit(1); };
if (!['simulated', 'x402'].includes(arg('--payment') ?? 'simulated')) usage('--payment must be simulated or x402');
const x402 = arg('--payment') === 'x402';
const path = name => fileURLToPath(new URL(name, import.meta.url));
const version = async name => JSON.parse(await readFile(path(`node_modules/${name}/package.json`))).version;
const report = await readFile(path('../interop/report.txt'));
const replacement = Buffer.from('Replacement report\n');
const startedAt = new Date().toISOString().slice(0, 19) + 'Z';

const keyA = Ed25519Keypair.generate(), keyB = Ed25519Keypair.generate(), unrelated = Ed25519Keypair.generate();
const multisig = MultiSigPublicKey.fromPublicKeys({
  threshold: 1, publicKeys: [keyA, keyB].map(key => ({ publicKey: key.getPublicKey(), weight: 1 }))
});
const buyer = {
  address: multisig.toSuiAddress(), threshold: 1, publicKeys: [keyA, keyB].map(key => key.getPublicKey().toBase64())
};
const clientA = { signer: multisig.getSigner(keyA), address: buyer.address };

// x402: the payer holds an EVM key that Client A alone uses. Offline it lives in memory. On testnet it comes
// from a key file, after the guard has checked everything it can before anything is stored.
let payer, payerKey, payment;
if (x402) {
  const payTo = arg('--pay-to') ?? privateKeyToAccount(generatePrivateKey()).address; // a fresh address, its key discarded
  if (!isAddress(payTo)) usage('--pay-to must be an EVM address');
  const endpoints = { rpc: arg('--rpc'), facilitator: arg('--facilitator') };
  payerKey = testnet
    ? await preflight({ keyPath: resolve(arg('--key') ?? KEY_FILE), chain: chainFor(true, null, endpoints) })
    : generatePrivateKey();
  payer = privateKeyToAccount(payerKey);
  payment = { payer: payer.address, payTo, ...endpoints };
}

const seller = await start({ testnet, address: buyer.address, original: report, replacement, payment });
const { origin, state, transport, config, deliveries, pay } = seller;
const checks = [];
let settled = false, anchor;

// Counters are checked after every recorded check, as in interop/run.mjs.
function record(name, result) {
  assert.equal(state.taskSubmissions, 0);
  assert.equal(state.settlementRequests, settled ? 1 : 0);
  assert.equal(state.charges, settled ? 1 : 0);
  checks.push({ name, ...result });
}

function clientB(input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path('client-b.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 180_000 });
    let text = '';
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.stdout.on('data', chunk => { text += chunk; });
    child.on('close', code => {
      try {
        assert.equal(code, 0, 'Client B failed');
        resolve(JSON.parse(text));
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

// The secret key goes to Client B on stdin only.
// `payment` is all Client B knows about the chain: its own payer address and the well-known config.
const inputs = (anchored, signAs = 'buyer', chained = Boolean(pay)) => ({
  origin, purchaseRef: 'purchase-42', anchor: anchored && { receiptId: anchor.receiptId, metadataHash: anchor.metadataHash },
  buyer, secretKey: keyB.getSecretKey(), signAs, config,
  ...(chained && { payment: { network: pay.network, asset: pay.asset, rpc: pay.rpc, payer: pay.payer } })
});
const strip = ({ recovered, ...rest }) => rest;
const files = new Map();
const put = (name, data) => files.set(name, data);
const json = value => JSON.stringify(value, null, 2) + '\n';
const probe = async (signing, status) => {
  const response = await (signing ? signedFetch(origin, { ...signing, path: '/purchases/purchase-42' }) : fetch(origin + '/purchases/purchase-42', { redirect: 'error' }));
  assert.equal(response.status, status);
  assert.equal((await response.arrayBuffer()).byteLength, 0);
  return response.status;
};

try {
  const { original, replacement: swapped } = deliveries;
  const storage = {};
  for (const [name, delivery, bytes] of [['original', original, report], ['replacement', swapped, replacement]]) {
    assert.ok(delivery.readbackMatched, `${name} readback differs from what was stored`);
    storage[name] = delivery.storage;
    put(`ciphertext-${name}.bin`, delivery.readback);
    record('storage-readback', { artifact: name, blobId: delivery.storage.blobId, bytes: delivery.storage.ciphertextBytes, parallelReads: 'matched' });
    assert.equal(delivery.agreement.sha256, sha256(bytes));
  }
  put('storage.json', json(storage));

  anchor = await agree(origin, { ...clientA, transport });
  assert.equal(anchor.receiptId, original.receipt.id);
  assert.equal(state.charges, 0);
  const locked = await probe(clientA, x402 ? 402 : 403);
  const savedAt = new Date().toISOString().slice(0, 19) + 'Z';
  const anchorFile = { ...anchor, savedBeforeSettlement: true, chargesAtSave: state.charges, savedAt };
  await mkdir(dir, { recursive: true });
  put('buyer-anchor.json', json(anchorFile));
  await writeFile(resolve(dir, 'buyer-anchor.json'), files.get('buyer-anchor.json'));
  record('anchor-saved-before-settlement', { chargesAtSave: 0, beforePaymentStatus: locked });

  if (x402) {
    // The person sees the saved anchor first. There is no way around this on testnet.
    if (testnet) await confirm({ anchorPath: resolve(dir, 'buyer-anchor.json'), payer: pay.payer, payTo: pay.payTo, amount: AMOUNT });
    const authorized = await payX402(origin, { ...clientA, account: payer }, anchor).catch(async error => {
      if (!error.refused) throw error;
      await seller.close();
      usage(`${error.message}. The seller recorded no payment; the anchor stays at ${resolve(dir, 'buyer-anchor.json')} and a new run makes a new receipt ID and hash.`);
    });
    settled = true;
    assert.equal(authorized.nonce, '0x' + anchor.metadataHash.slice('sha256:'.length));
    record('payment-authorized', { ...authorized, nonceIsAnchorMetadataHash: true });
  } else {
    await payOnce(origin, clientA, anchor);
    settled = true;
  }
  record('lost-settlement-response', { response: 'disconnected' });

  const expected = (delivery, outcome, extra) => ({
    outcome, structure: 'passed', task: 'found', receiptId: delivery.receipt.id, metadataHash: delivery.receipt.metadata_hash,
    blobId: delivery.storage.blobId, ciphertextSha256: delivery.storage.ciphertextSha256,
    sha256: delivery.agreement.sha256, matches_presented_agreement: true, ...extra
  });

  const unbound = delivery => x402 ? { payment: { status: 'unbound', nonce: nonceOf(delivery.receipt) } } : {};
  const recovered = await clientB(inputs(true));
  assert.deepEqual(strip(recovered), expected(original, 'verified', { id_verdict: 'matched', ...(x402 && { payment: recovered.payment }) }));
  if (x402) {
    // Client B found the settlement from the payer address and the nonce alone: the seller's copy is only compared.
    const found = recovered.payment;
    assert.equal(found.status, 'settled');
    assert.equal(found.nonce, nonceOf(original.receipt));
    assert.equal(found.transaction, state.settleResponse.transaction);
    assert.equal(typeof found.blockNumber, 'number');
  }
  assert.ok(Buffer.from(recovered.recovered, 'base64').equals(report));
  put('recovered-original.bin', Buffer.from(recovered.recovered, 'base64'));
  record('client-b-recovery', strip(recovered));

  state.substituted = true;
  const withAnchor = await clientB(inputs(true));
  assert.deepEqual(strip(withAnchor), expected(swapped, 'commitment-mismatch', { id_verdict: 'matched', ...unbound(swapped) }));
  assert.notEqual(withAnchor.metadataHash, anchor.metadataHash);
  assert.ok(Buffer.from(withAnchor.recovered, 'base64').equals(replacement));
  put('recovered-replacement.bin', Buffer.from(withAnchor.recovered, 'base64'));
  record('replacement-with-anchor', strip(withAnchor));

  // Without the saved hash the swap is accepted: this is the point of the experiment.
  const withoutAnchor = await clientB(inputs(false, 'buyer', false));
  assert.deepEqual(strip(withoutAnchor), expected(swapped, 'unanchored', { id_verdict: 'unanchored' }));
  record('replacement-without-anchor', strip(withoutAnchor));

  // The chain is a public anchor for a buyer who knows its own payer address: no saved hash is needed.
  let chained;
  if (x402) {
    chained = await clientB(inputs(false));
    assert.deepEqual(strip(chained), expected(swapped, 'payment-unbound', { id_verdict: 'unanchored', ...unbound(swapped) }));
    record('replacement-without-anchor-chain-check', strip(chained));
  }
  state.substituted = false;

  const own = await clientB(inputs(true, 'self'));
  assert.deepEqual(own, { outcome: 'denied' });
  record('copied-reference-own-address', own);
  record('copied-reference-unrelated-principal', { http: await probe({ signer: unrelated, address: unrelated.toSuiAddress() }, 404) });
  record('no-credentials', { http: await probe(null, 401) });

  // Challenge the key service directly, with the buyer's identity in the ciphertext.
  for (const [name, key] of [['key-service-device-own-address', keyB], ['key-service-unrelated-principal', unrelated]]) {
    const result = await transport.decrypt({ bytes: original.readback, address: key.toSuiAddress(), signer: key });
    assert.equal(result, null);
    record(name, { outcome: 'key-denied' });
  }

  assert.equal(state.settlementRequests, 1);
  assert.equal(state.charges, 1);
  assert.equal(state.taskSubmissions, 0);
  const counters = {
    settlementRequests: state.settlementRequests, [x402 ? 'charges' : 'simulatedCharges']: state.charges, taskSubmissions: state.taskSubmissions,
    ...(x402 && { facilitatorVerifies: state.facilitatorVerifies, facilitatorSettles: state.facilitatorSettles })
  };
  if (x402) assert.deepEqual([counters.facilitatorVerifies, counters.facilitatorSettles], [1, 1]);

  put('receipt-original.json', json(original.receipt));
  put('receipt-replacement.json', json(swapped.receipt));
  put('client-a-record.json', json({
    runtime: 'node ' + process.version, devicePublicKey: keyA.getPublicKey().toBase64(), buyer: buyer.address,
    anchor, blobUrl: transport.blobUrl(original.agreement.delivery.blobId), settlementResponse: 'disconnected'
  }));
  put('client-b-record.json', json({
    runtime: 'node ' + process.version, devicePublicKey: keyB.getPublicKey().toBase64(), buyer: buyer.address,
    given: { fields: Object.keys(inputs(true)), anchor: inputs(true).anchor, signAs: ['buyer', 'self'], ...(x402 && { payment: inputs(true).payment }) },
    results: {
      'client-b-recovery': strip(recovered), 'replacement-with-anchor': strip(withAnchor),
      'replacement-without-anchor': strip(withoutAnchor),
      ...(x402 && { 'replacement-without-anchor-chain-check': strip(chained) }), 'copied-reference-own-address': own
    }
  }));
  put('run-record.json', json({
    mode: testnet ? 'testnet' : 'offline', ...(x402 && { payment: 'x402' }), startedAt, config,
    sdk: { '@mysten/seal': await version('@mysten/seal'), '@mysten/sui': await version('@mysten/sui') },
    buyer, counters, checks
  }));
  const verifier = await readFile(path('verify.py'));
  put('verify.py', verifier);
  if (x402) {
    checkVerifyConstants(verifier.toString());
    put('payment-record.json', json({
      protocol: 'x402', x402Version: 2, scheme: 'exact', network: pay.network, asset: pay.asset, amount: AMOUNT,
      payTo: pay.payTo, payer: pay.payer, nonce: nonceOf(original.receipt), facilitator: pay.facilitator, rpc: pay.rpc,
      settleResponse: state.settleResponse,
      foundByClientB: { transaction: recovered.payment.transaction, blockNumber: recovered.payment.blockNumber }
    }));
    const secret = payerKey.slice(2).toLowerCase();
    for (const [name, data] of files) {
      const text = Buffer.from(data).toString('latin1').toLowerCase();
      assert.ok(!text.includes(secret) && !text.includes('suiprivkey'), `${name} holds a private key`);
    }
  }

  const names = [...files.keys()].sort();
  for (const name of names.filter(name => name !== 'buyer-anchor.json')) await writeFile(resolve(dir, name), files.get(name));
  await writeFile(resolve(dir, 'SHA256SUMS'), names.map(name => `${sha256(files.get(name))}  ${name}\n`).join(''));
  // Offline, the bundle is also checked against the stand-in chain by the standalone verifier.
  if (x402 && !testnet) {
    const { stdout } = await promisify(execFile)('python3', ['-I', path('verify.py'), dir, '--rpc', pay.rpc]);
    assert.equal(JSON.parse(stdout).results.payment.onchain, 'confirmed');
  }
  process.stdout.write(files.get('run-record.json'));
} catch (error) {
  // A paid run that fails later must still leave the transaction hash on disk. Not part of SHA256SUMS; no key in it.
  if (x402 && state.settleResponse) {
    const name = 'settled-but-incomplete.json';
    await mkdir(dir, { recursive: true });
    await writeFile(resolve(dir, name), json({
      note: 'The payment settled but the run did not finish: this is not a complete bundle.',
      error: String(error?.message ?? error).split('\n')[0], anchor, settleResponse: state.settleResponse
    }));
    process.stderr.write(`Payment settled but the run failed: see ${resolve(dir, name)}\n`);
  }
  throw error;
} finally {
  await seller.close();
}
