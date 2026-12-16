// Loopback seller. Only /rpc implements an A2A operation. Offline runs also host the stand-ins.
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { authenticate } from './auth.mjs';
import { receipt, serialise, sha256 } from './receipt.mjs';
import { TESTNET, identityOf, makeTransport, offline } from './transport.mjs';
import { standins } from './standins.mjs';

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
async function deliver(transport, address, plaintext, { createdAt, id, config }) {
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
    }
  };
  return {
    agreement, receipt: receipt(serialise(agreement), id, createdAt), readback: first,
    storage: { blobId, url: transport.blobUrl(blobId), ciphertextSha256, ciphertextBytes: ciphertext.length },
    readbackMatched: first.equals(ciphertext) && second.equals(ciphertext)
  };
}

export async function start({ testnet, address, original, replacement }) {
  const state = { charges: 0, settlementRequests: 0, taskSubmissions: 0, substituted: false };
  const stand = testnet ? null : standins();
  let transport, deliveries;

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
    if (route === 'POST /settle') {
      state.settlementRequests++;
      if ((await readJson(req))?.purchaseRef !== terms.purchaseRef) return status(404);
      if (state.charges) return json({ purchaseRef: terms.purchaseRef, settled: true });
      state.charges++;
      // Simulate losing the response after the only charge has been recorded.
      return res.destroy();
    }
    if (route === 'GET /purchases/' + terms.purchaseRef) {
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
  const origin = 'http://127.0.0.1:' + server.address().port;
  const config = testnet ? TESTNET : offline(origin);
  transport = makeTransport(config);
  const close = () => new Promise(resolve => server.close(resolve));
  try {
    const createdAt = new Date().toISOString().slice(0, 19) + 'Z';
    const meta = { createdAt, id: randomUUID(), config };
    // The replacement keeps the receipt id and creation time. Everything it commits to changes.
    deliveries = {
      original: await deliver(transport, address, original, meta),
      replacement: await deliver(transport, address, replacement, meta)
    };
  } catch (error) {
    await close();
    throw error;
  }
  return { origin, state, close, transport, config, deliveries };
}
