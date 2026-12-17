// Storage and encryption behind one interface. Walrus is plain HTTP in both modes (the offline
// stand-in serves the same routes). Only the encryption differs: Seal testnet or a stand-in.
import { bcs } from '@mysten/sui/bcs';

export const identityOf = address => Buffer.from(bcs.Address.serialize(address).toBytes()).toString('hex');

export const TESTNET = {
  mode: 'testnet',
  publisher: 'https://publisher.walrus-testnet.walrus.space',
  aggregator: 'https://aggregator.walrus-testnet.walrus.space',
  fullnode: 'https://fullnode.testnet.sui.io:443',
  sealAggregator: 'https://seal-aggregator-testnet.mystenlabs.com',
  packageId: '0x2b5472a9002d97045c8448cda76284aa0de81df3ab902fdfc785feaa2c0b4cc0',
  keyServer: '0xb012378c9f3799fb5b1a7083da74a4069e3c3f1c93de0b27212a5799ce1e1e98',
  threshold: 1
};

export const offline = origin => ({
  mode: 'offline', publisher: origin, aggregator: origin, keyService: origin + '/seal', threshold: 1
});

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const timeout = () => AbortSignal.timeout(30_000);

// Returns { store, read, blobUrl, encrypt, decrypt }. decrypt gives null when the key service refuses.
export function makeTransport(config) {
  const blobUrl = blobId => `${config.aggregator}/v1/blobs/${blobId}`;
  const testnet = config.mode === 'testnet';

  async function store(bytes) {
    const response = await fetch(`${config.publisher}/v1/blobs?epochs=1`, {
      method: 'PUT', body: bytes, redirect: 'error', signal: timeout()
    });
    if (!response.ok) throw new Error('Blob store failed: HTTP ' + response.status);
    const reply = await response.json();
    const blobId = reply.newlyCreated?.blobObject?.blobId ?? reply.alreadyCertified?.blobId;
    if (typeof blobId !== 'string') throw new Error('Unexpected blob store reply');
    return blobId;
  }

  // A fresh blob can take a few seconds to become readable.
  async function read(blobId) {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(blobUrl(blobId), { redirect: 'error', signal: timeout() });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      if (attempt === 6) throw new Error('Blob read failed: HTTP ' + response.status);
      await wait(2000);
    }
  }

  async function seal() {
    const [{ SuiGrpcClient }, { SealClient }] = await Promise.all([import('@mysten/sui/grpc'), import('@mysten/seal')]);
    const client = new SuiGrpcClient({ baseUrl: config.fullnode, network: 'testnet' });
    const sealClient = new SealClient({
      suiClient: client, verifyKeyServers: false,
      serverConfigs: [{ objectId: config.keyServer, weight: 1, aggregatorUrl: config.sealAggregator }]
    });
    return { client, sealClient };
  }

  async function encrypt(address, bytes) {
    const id = identityOf(address);
    if (testnet) {
      const { sealClient } = await seal();
      const { encryptedObject } = await sealClient.encrypt({ threshold: config.threshold, packageId: config.packageId, id, data: bytes });
      return Buffer.from(encryptedObject);
    }
    const response = await fetch(`${config.keyService}/encrypt?identity=${id}`, {
      method: 'POST', body: bytes, redirect: 'error', signal: timeout()
    });
    if (!response.ok) throw new Error('Encrypt failed: HTTP ' + response.status);
    return Buffer.from(await response.arrayBuffer());
  }

  // The identity always comes from the ciphertext. `address` is only the sender asking for the key.
  async function decrypt({ bytes, address, signer }) {
    if (!testnet) {
      const { keyRequest, decrypt: open } = await import('./standins.mjs');
      const identity = bytes.subarray(0, 32).toString('hex');
      const { signature } = await signer.signPersonalMessage(new TextEncoder().encode(keyRequest(identity)));
      const response = await fetch(`${config.keyService}/key`, {
        method: 'POST', body: JSON.stringify({ identity, address, signature }), redirect: 'error', signal: timeout()
      });
      if (response.status === 403) return null;
      if (!response.ok) throw new Error('Key request failed: HTTP ' + response.status);
      return open(Buffer.from((await response.json()).key, 'hex'), bytes);
    }
    const [{ SessionKey, EncryptedObject, NoAccessError }, { Transaction }, { fromHex }] = await Promise.all([
      import('@mysten/seal'), import('@mysten/sui/transactions'), import('@mysten/sui/utils')
    ]);
    const { client, sealClient } = await seal();
    const sessionKey = await SessionKey.create({
      address, packageId: config.packageId, ttlMin: 10, signer, suiClient: client
    });
    const tx = new Transaction();
    tx.moveCall({
      target: `${config.packageId}::private_seal::seal_approve`,
      arguments: [tx.pure.vector('u8', fromHex(EncryptedObject.parse(bytes).id))]
    });
    const txBytes = await tx.build({ client, onlyTransactionKind: true });
    try {
      return Buffer.from(await sealClient.decrypt({ data: bytes, sessionKey, txBytes }));
    } catch (error) {
      if (error instanceof NoAccessError) return null;
      throw error;
    }
  }

  return { store, read, blobUrl, encrypt, decrypt };
}
