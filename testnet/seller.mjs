// Loopback seller. Only /rpc implements an A2A operation. Offline runs also host the stand-ins.
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { authenticate } from './auth.mjs';
import { receipt, serialise, sha256 } from './receipt.mjs';
import { TESTNET, identityOf, makeTransport, offline } from './transport.mjs';
import { standins } from './standins.mjs';
import { AMOUNT, agreementPayment, b64, chainFor, nonceOf, requirements, same, unb64 } from './payment.mjs';

const terms = JSON.parse(readFileSync(new URL('../interop/agreement.json', import.meta.url), 'utf8'));

async function readJson(req) {
  let text = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 8192) throw new RangeError('Oversized fixture request');
  }
  return JSON.parse(text);
}

// Encrypt for the buyer, store, read back twice in parallel, then build the agreement and receipt.
async function deliver(transport, address, plaintext, { createdAt, id, config, pay }) {
  const ciphertext = await transport.encrypt(address, plaintext);
  const blobId = await transport.store(ciphertext);
  const [first, second] = await Promise.all([transport.read(blobId), transport.read(blobId)]);
  const ciphertextSha256 = sha256(ciphertext);
  const testnet = config.mode === 'testnet';
  const agreement = {
    provider: terms.provider, tenant: terms.tenant, taskId: terms.taskId, artifactId: terms.artifactId,
    revision: terms.revision, sha256: sha256(plaintext), recipient: address, purchaseRef: terms.purchaseRef,
    accessUntil: new Date(Date.parse(createdAt) + 7 * 86_400_000).toISOString().slice(0, 19) + 'Z',
    retrievalPath: '/purchases/' + terms.purchaseRef,
    delivery: {
      storage: testnet ? 'walrus-testnet' : 'walrus-standin', blobId, ciphertextSha256,
      ciphertextBytes: ciphertext.length, encryption: testnet ? 'seal-testnet' : 'seal-standin',
      packageId: config.packageId ?? 'standin', policy: 'private_seal', identity: identityOf(address),
      threshold: config.threshold
    },
    ...(pay && { payment: agreementPayment(pay) })
  };
  return {
    agreement, receipt: receipt(serialise(agreement), id, createdAt), readback: first,
    storage: { blobId, url: transport.blobUrl(blobId), ciphertextSha256, ciphertextBytes: ciphertext.length },
    readbackMatched: first.equals(ciphertext) && second.equals(ciphertext)
  };
}

// `payment` ({ payer, payTo, rpc?, facilitator? }) switches the paid step from POST /settle to x402.
export async function start({ testnet, address, original, replacement, payment }) {
  const state = {
    charges: 0, settlementRequests: 0, taskSubmissions: 0, substituted: false,
    ...(payment && { facilitatorVerifies: 0, facilitatorSettles: 0, settleResponse: null })
  };
  const stand = testnet ? null : standins(payment && { payer: payment.payer });
  let transport, deliveries, origin, pay;

  // x402 over HTTP: 402 with the requirements, then the signed authorization in PAYMENT-SIGNATURE.
  function required(res, error) {
    const resource = { url: origin + '/purchases/' + terms.purchaseRef, mimeType: 'application/json' };
    res.writeHead(402, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, error, resource, accepts: [requirements(pay)] }) }).end();
  }

  async function paywall(req, res) {
    const header = req.headers['payment-signature'];
    if (!header) return required(res, 'PAYMENT-SIGNATURE header is required');
    state.settlementRequests++;
    const paymentRequirements = requirements(pay);
    let paymentPayload, auth;
    try { paymentPayload = unb64(header); auth = paymentPayload.payload.authorization; } catch { return res.writeHead(400).end(); }
    // The nonce must be the ORIGINAL receipt's metadata hash, even if a replacement is being served.
    const fits = paymentPayload.x402Version === 2 && isDeepStrictEqual(paymentPayload.accepted, paymentRequirements) &&
      same(auth.from, pay.payer) && same(auth.to, pay.payTo) && auth.value === AMOUNT &&
      same(auth.nonce, nonceOf(deliveries.original.receipt));
    if (!fits) return required(res, 'invalid_payload');
    // Says what the facilitator answered. A /settle that got no answer may still have been broadcast.
    const first = text => String(text).split('\n')[0].slice(0, 300);
    const ask = async (step, counter) => {
      state[counter]++;
      let reply, body;
      try {
        reply = await fetch(`${pay.facilitator}/${step}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(60_000),
          body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements })
        });
        body = reply.ok ? await reply.json().catch(() => null) : null;
      } catch (error) {
        return step === 'settle' ? 'settle: no answer from the facilitator, the payment may still settle'
          : `verify: facilitator unreachable (${first(error.cause?.code ?? error.name)})`;
      }
      return body && typeof body === 'object' ? body : `${step}: facilitator answered HTTP ${reply.status}`;
    };
    const verified = await ask('verify', 'facilitatorVerifies');
    if (typeof verified === 'string') return required(res, verified);
    if (!verified.isValid) {
      const { invalidReason = 'invalid_payment', invalidMessage } = verified;
      return required(res, `verify: ${first(invalidReason)}${invalidMessage ? ': ' + first(invalidMessage) : ''}`);
    }
    const settled = await ask('settle', 'facilitatorSettles');
    if (typeof settled === 'string') return required(res, settled);
    if (!settled.success) {
      const { errorReason = 'settlement_failed', errorMessage, transaction } = settled;
      return required(res, `settle: ${first(errorReason)}${errorMessage ? ': ' + first(errorMessage) : ''}${transaction ? ` (transaction ${first(transaction)})` : ''}`);
    }
    state.charges++;
    state.settleResponse = settled;
    // Simulate losing the response after the only charge has been recorded.
    res.destroy();
  }

  async function handle(req, res) {
    const status = code => res.writeHead(code).end();
    const json = body => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    const caller = await authenticate(req);
    if (!caller) return status(401);
    // Valid credentials for anyone but the buyer never reveal whether the purchase exists.
    if (caller !== address) return status(404);
    const route = req.method + ' ' + req.url;
    const current = state.substituted ? deliveries.replacement : deliveries.original;

    if (route === 'POST /rpc') {
      const rpc = await readJson(req);
      const id = rpc?.id ?? null;
      const fail = (code, message) => json({ jsonrpc: '2.0', id, error: { code, message } });
      if (rpc?.jsonrpc !== '2.0' || id === null) return fail(-32600, 'Invalid request');
      if (req.headers['a2a-version'] !== '1.0') return fail(-32009, 'Version not supported');
      if (rpc.method === 'SendMessage' || rpc.method === 'SendStreamingMessage') state.taskSubmissions++;
      if (rpc.method !== 'GetTask') return fail(-32601, 'Method not found');
      if (rpc.params?.tenant !== terms.tenant || rpc.params?.id !== terms.taskId) return fail(-32001, 'Task not found');
      return json({
        jsonrpc: '2.0', id,
        result: {
          id: terms.taskId, status: { state: 'TASK_STATE_COMPLETED' },
          artifacts: [{
            artifactId: terms.artifactId,
            parts: [{
              url: transport.blobUrl(current.agreement.delivery.blobId),
              mediaType: 'application/octet-stream', filename: 'report.txt.seal'
            }]
          }]
        }
      });
    }
    if (route === 'GET /offer') return json({ receipt: deliveries.original.receipt });
    if (route === 'POST /settle' && !pay) {
      state.settlementRequests++;
      if ((await readJson(req))?.purchaseRef !== terms.purchaseRef) return status(404);
      if (state.charges) return json({ purchaseRef: terms.purchaseRef, settled: true });
      state.charges++;
      // Simulate losing the response after the only charge has been recorded.
      return res.destroy();
    }
    if (route === 'GET /purchases/' + terms.purchaseRef) {
      if (pay && !state.charges) return paywall(req, res);
      return state.charges ? json({ receipt: current.receipt }) : status(403);
    }
    return status(404);
  }

  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    (async () => { if (!(stand && await stand(req, res))) await handle(req, res); })()
      .catch(() => res.headersSent ? res.destroy() : res.writeHead(400).end());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  const config = testnet ? TESTNET : offline(origin);
  transport = makeTransport(config);
  const close = () => new Promise(resolve => server.close(resolve));
  try {
    const createdAt = new Date().toISOString().slice(0, 19) + 'Z';
    pay = payment && { ...chainFor(testnet, origin, payment), payTo: payment.payTo, payer: payment.payer };
    const meta = { createdAt, id: randomUUID(), config, pay };
    // The replacement keeps the receipt id and creation time. Everything it commits to changes.
    deliveries = {
      original: await deliver(transport, address, original, meta),
      replacement: await deliver(transport, address, replacement, meta)
    };
  } catch (error) {
    await close();
    throw error;
  }
  return { origin, state, close, transport, config, deliveries, pay };
}
