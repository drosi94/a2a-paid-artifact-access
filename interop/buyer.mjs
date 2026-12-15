// Client A. The handoff contains only information available before settlement.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const expected = JSON.parse(await readFile(new URL('./agreement.json', import.meta.url)));
const headers = { Authorization: 'Bearer test-client-a' };

export async function agree(origin) {
  const offer = await fetch(origin + '/offer', { headers, redirect: 'error' });
  assert.equal(offer.status, 200);
  const agreement = await offer.json();
  // Standing test expectation, analogous to the terms the buyer accepted.
  assert.deepEqual(agreement, expected);

  const read = await fetch(origin + '/rpc', {
    method: 'POST',
    redirect: 'error',
    headers: { ...headers, 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'GetTask',
      params: { tenant: agreement.tenant, id: agreement.taskId }
    })
  });
  assert.equal(read.status, 200);
  const { jsonrpc, id, result } = await read.json();
  assert.equal(jsonrpc, '2.0');
  assert.equal(id, 1);
  assert.equal(result.id, agreement.taskId);
  assert.equal(result.status.state, 'TASK_STATE_COMPLETED');
  const artifact = result.artifacts.find(a => a.artifactId === agreement.artifactId);
  assert.equal(artifact.parts[0].url, origin + agreement.retrievalPath);
  return Object.freeze(agreement);
}

export async function payOnce(origin, agreement) {
  // The fixture commits the simulated payment and drops the socket before headers.
  await assert.rejects(fetch(origin + '/settle', {
    method: 'POST',
    redirect: 'error',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ purchaseRef: agreement.purchaseRef })
  }), error => ['UND_ERR_SOCKET', 'ECONNRESET'].includes(error.cause?.code));
}
