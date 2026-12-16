// STAND-INS for offline runs only. Never mounted with --testnet.
// A Walrus publisher/aggregator look-alike and a Seal key service look-alike (AES-256-GCM,
// one HMAC-derived key per identity). They do not model Walrus or Seal beyond the routes used.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { isValidPersonalMessageSignature } from '@mysten/sui/verify';
import { bcs } from '@mysten/sui/bcs';
import { x402Standins } from './x402-standins.mjs';

export const keyRequest = identity => 'seal-standin key for ' + identity;

// Ciphertext layout: identity (32) | iv (12) | tag (16) | body.
export function encrypt(key, identity, bytes) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([Buffer.from(identity, 'hex'), iv, cipher.getAuthTag(), body]);
}

export function decrypt(key, bytes) {
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(32, 44));
  decipher.setAuthTag(bytes.subarray(44, 60));
  return Buffer.concat([decipher.update(bytes.subarray(60)), decipher.final()]);
}

async function body(req) {
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 1 << 20) throw new RangeError('Oversized stand-in request');
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

// `payment` ({ payer }) adds the x402 facilitator and chain stand-ins.
export function standins(payment) {
  const master = randomBytes(32), blobs = new Map(), x402 = payment && x402Standins(payment);
  const keyFor = identity => createHmac('sha256', master).update(identity).digest();

  // Resolves true when the request belonged to a stand-in route.
  return async function handle(req, res) {
    const url = new URL(req.url, 'http://standin');
    const json = (code, value) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));

    if (x402 && await x402(req, res)) return true;

    if (req.method === 'PUT' && url.pathname === '/v1/blobs') {
      const bytes = await body(req);
      const blobId = createHash('sha256').update(bytes).digest('base64url');
      const known = blobs.has(blobId);
      blobs.set(blobId, bytes);
      json(200, known ? { alreadyCertified: { blobId } } : { newlyCreated: { blobObject: { blobId } } });
      return true;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/v1/blobs/')) {
      const bytes = blobs.get(url.pathname.slice('/v1/blobs/'.length));
      bytes ? res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(bytes) : res.writeHead(404).end();
      return true;
    }
    // Encryption is public in Seal. Here the service holds the only key, so it encrypts.
    if (req.method === 'POST' && url.pathname === '/seal/encrypt') {
      const identity = url.searchParams.get('identity');
      res.writeHead(200).end(encrypt(keyFor(identity), identity, await body(req)));
      return true;
    }
    // Mirrors the owner-only policy: the signer must be the address, and identity == bcs(address).
    if (req.method === 'POST' && url.pathname === '/seal/key') {
      const { identity, address, signature } = JSON.parse(await body(req));
      const owner = Buffer.from(bcs.Address.serialize(address).toBytes()).toString('hex');
      const valid = identity === owner &&
        await isValidPersonalMessageSignature(keyRequest(identity), signature, { address, offline: true }).catch(() => false);
      valid ? json(200, { key: keyFor(identity).toString('hex') }) : res.writeHead(403).end();
      return true;
    }
    return false;
  };
}
