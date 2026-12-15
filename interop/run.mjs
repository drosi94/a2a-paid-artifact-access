// Offline test orchestrator. Only the harness sees the provider's test controls.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { agree, payOnce } from './buyer.mjs';
import { start } from './server.mjs';

const client = process.argv[2] || fileURLToPath(new URL('./recover.py', import.meta.url));
const report = await readFile(new URL('./report.txt', import.meta.url));
const digest = createHash('sha256').update(report).digest('hex');
const { origin, state, close } = await start();
const checks = [];

function recover(agreement, overrides = {}) {
  const input = {
    agreement, token: 'test-client-b', principal: 'buyer-1', tenant: 'lab', ...overrides
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON || 'python3', ['-I', client, origin],
      { stdio: ['pipe', 'pipe', 'inherit'], timeout: 10000 });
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

async function probe(path, token, status) {
  const response = await fetch(origin + path, {
    headers: token ? { Authorization: 'Bearer ' + token } : {},
    redirect: 'error'
  });
  assert.equal(response.status, status);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.length, 0);
  return response.status;
}

function record(name, result) {
  assert.equal(state.taskSubmissions, 0);
  assert.equal(state.settlementRequests, 1);
  assert.equal(state.charges, 1);
  checks.push({ name, minutes: state.minutes, ...result });
}

try {
  const agreement = await agree(origin);
  const path = agreement.retrievalPath;
  assert.equal(agreement.sha256, digest);
  const locked = await probe(path, 'test-client-a', 403);
  assert.equal(state.charges, 0);
  await payOnce(origin, agreement);
  record('lost-settlement-response', { beforePaymentStatus: locked, response: 'disconnected' });

  // Control: a temporary link works initially and then expires before the purchase.
  const shortLink = '/temporary/report';
  const control = await fetch(origin + shortLink, {
    method: 'HEAD', headers: { Authorization: 'Bearer test-client-a' }, redirect: 'error'
  });
  assert.equal(control.status, 200);
  state.minutes = 60;
  record('expired-temporary-url', { http: await probe(shortLink, 'test-client-b', 410) });

  async function check(name, outcome, overrides, task = state.purged ? 'missing' : 'found') {
    const result = await recover(agreement, overrides);
    const expected = { outcome, task };
    if (outcome === 'verified') expected.sha256 = digest;
    assert.deepEqual(result, expected, name);
    record(name, result);
  }

  await check('second-client', 'verified');
  const retries = await Promise.all([recover(agreement), recover(agreement)]);
  for (const result of retries) {
    assert.deepEqual(result, { outcome: 'verified', task: 'found', sha256: digest });
  }
  record('parallel-retries', { verified: retries.length });

  await check('recipient-binding', 'recipient-mismatch', {
    principal: 'buyer-2', token: 'test-other'
  }, 'skipped');
  await check('tenant-binding', 'recipient-mismatch', { tenant: 'other' }, 'skipped');
  // Independently challenge the server even when a client ignores recipient checks.
  for (const [name, token, expected] of [
    ['other-buyer', 'test-other', 404], ['other-tenant', 'test-tenant', 404],
    ['no-credentials', null, 401]
  ]) record(name, { http: await probe(path, token, expected) });

  state.revision = 'v2';
  await check('changed-revision', 'revision-mismatch');
  state.revision = 'v1';
  state.tampered = true;
  await check('changed-bytes', 'digest-mismatch');
  state.tampered = false;
  state.unavailable = true;
  await check('temporary-outage', 'unavailable');
  state.unavailable = false;
  await check('outage-retry', 'verified');
  state.purged = true;
  await check('purged-task', 'verified');

  state.minutes = 7 * 24 * 60;
  await check('closed-window', 'expired');
  record('other-buyer-after-expiry', { http: await probe(path, 'test-other', 404) });
  console.log(JSON.stringify({
    fixture: 'synthetic-report-v1', agreement,
    settlementRequests: state.settlementRequests,
    simulatedCharges: state.charges,
    taskSubmissions: state.taskSubmissions,
    passed: checks.length, checks
  }, null, 2));
} finally {
  await close();
}
