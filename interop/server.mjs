// Loopback test fixture. Only /rpc implements an A2A operation.
// The other routes model a seller and storage service, with synthetic identities.
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const offer = JSON.parse(readFileSync(new URL('agreement.json', import.meta.url), 'utf8'));
const report = readFileSync(new URL('report.txt', import.meta.url));
const epoch = Date.parse('2030-01-01T00:00:00Z');
const identities = new Map([
  ['Bearer test-client-a', { buyer: 'buyer-1', tenant: 'lab' }],
  ['Bearer test-client-b', { buyer: 'buyer-1', tenant: 'lab' }],
  ['Bearer test-other', { buyer: 'buyer-2', tenant: 'lab' }],
  ['Bearer test-tenant', { buyer: 'buyer-1', tenant: 'other' }],
]);

async function readJson(req) {
  let text = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 8192) throw new RangeError('Oversized fixture request');
  }
  return JSON.parse(text);
}

export async function start() {
  const state = {
    minutes: 0, charges: 0, settlementRequests: 0, taskSubmissions: 0, purged: false,
    tampered: false, revision: offer.revision, unavailable: false,
  };

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const status = code => res.writeHead(code).end();
    const json = body => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    const identity = identities.get(req.headers.authorization);
    if (!identity) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return status(401);
    }
    const authorized = identity.buyer === offer.recipient && identity.tenant === offer.tenant;
    const route = req.method + ' ' + req.url;

    if (route === 'POST /rpc') {
      const rpc = await readJson(req);
      const id = rpc?.id ?? null;
      const fail = (code, message) => json({ jsonrpc: '2.0', id, error: { code, message } });
      if (rpc?.jsonrpc !== '2.0' || id === null) return fail(-32600, 'Invalid request');
      if (req.headers['a2a-version'] !== '1.0') return fail(-32009, 'Version not supported');
      if (rpc.method === 'SendMessage' || rpc.method === 'SendStreamingMessage') {
        state.taskSubmissions++;
      }
      if (rpc.method !== 'GetTask') return fail(-32601, 'Method not found');
      if (!authorized || state.purged || rpc.params?.tenant !== offer.tenant ||
          rpc.params?.id !== offer.taskId) return fail(-32001, 'Task not found');
      return json({
        jsonrpc: '2.0', id,
        result: {
          id: offer.taskId,
          status: { state: 'TASK_STATE_COMPLETED' },
          artifacts: [{
            artifactId: offer.artifactId,
            parts: [{ url: origin + offer.retrievalPath, mediaType: 'text/plain', filename: 'report.txt' }],
          }],
        },
      });
    }

    if (!authorized) return status(404);
    const now = epoch + state.minutes * 60_000;
    const expired = now >= Date.parse(offer.accessUntil);
    if (route === 'GET /offer') return json(offer);
    if (route === 'POST /settle') {
      state.settlementRequests++;
      if (req.headers.authorization !== 'Bearer test-client-a') return status(403);
      const purchase = await readJson(req);
      if (purchase?.purchaseRef !== offer.purchaseRef) return status(404);
      if (state.charges) return json({ purchaseRef: offer.purchaseRef, settled: true });
      if (expired) return status(410);
      state.charges++;
      // Simulate losing the response after the only charge has been recorded.
      return res.destroy();
    }

    const temporary = route === 'GET /temporary/report' || route === 'HEAD /temporary/report';
    if (!temporary && route !== 'GET ' + offer.retrievalPath) return status(404);
    if (!state.charges) return status(403);
    if (expired || (temporary && state.minutes >= 10)) return status(410);
    if (state.unavailable) return status(503);
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Artifact-Revision': state.revision,
    });
    res.end(state.tampered ? 'Substituted report\n' : report);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => res.writeHead(400).end());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { origin, state, close: () => new Promise(resolve => server.close(resolve)) };
}
