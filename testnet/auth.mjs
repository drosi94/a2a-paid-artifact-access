// Request signing for the seller. A personal-message signature covers method, path and time.
import { isValidPersonalMessageSignature } from '@mysten/sui/verify';

const message = (method, path, time) => `${method} ${path} ${time}`;

export async function signedFetch(origin, { signer, address, method = 'GET', path, body, headers }) {
  const time = new Date().toISOString().slice(0, 19) + 'Z';
  const { signature } = await signer.signPersonalMessage(new TextEncoder().encode(message(method, path, time)));
  return fetch(origin + path, {
    method, body, redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: {
      ...headers, 'X-Sui-Address': address, 'X-Sui-Time': time, 'X-Sui-Signature': signature,
      ...(body && { 'Content-Type': 'application/json', 'A2A-Version': '1.0' })
    }
  });
}

// The claimed address, or null for missing, stale or invalid credentials.
export async function authenticate(req) {
  const address = req.headers['x-sui-address'], time = req.headers['x-sui-time'];
  const signature = req.headers['x-sui-signature'];
  if (!address || !time || !signature) return null;
  const age = Date.now() - Date.parse(time);
  if (!(age < 5 * 60_000 && age > -5 * 60_000)) return null;
  try {
    const ok = await isValidPersonalMessageSignature(message(req.method, req.url, time), signature,
      { address, offline: true });
    return ok ? address : null;
  } catch { return null; }
}
