// x402 v2 `exact` payments on EVM with EIP-3009, as the x402 spec snapshot describes them, plus the
// chain reads (plain JSON-RPC through viem) that Client B uses to find a settlement without the seller.
// Known limit: the agreement asserts the link between the EVM payer and the Sui recipient; neither key signs for the other.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createPublicClient, getAbiItem, http, keccak256, parseAbi, parseEventLogs, toHex } from 'viem';

export const AMOUNT = '10000'; // 0.01 with 6 decimals
export const KEY_FILE = fileURLToPath(new URL('./.payer-key', import.meta.url));
export const STANDIN_USDC = '0x5757575757575757575757575757575757575757';
export const CHAINS = {
  testnet: {
    network: 'eip155:84532', chainId: 84532, asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    rpc: 'https://sepolia.base.org', facilitator: 'https://x402.org/facilitator'
  },
  offline: { network: 'eip155:31337', chainId: 31337, asset: STANDIN_USDC }
};
export const chainFor = (testnet, origin, { rpc, facilitator } = {}) => testnet
  ? { ...CHAINS.testnet, ...(rpc && { rpc }), ...(facilitator && { facilitator }) }
  : { ...CHAINS.offline, rpc: origin + '/chain', facilitator: origin + '/facilitator' };

export const same = (a, b) => a.toLowerCase() === b.toLowerCase();
export const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64');
export const unb64 = text => JSON.parse(Buffer.from(text, 'base64'));
export const readKey = async path => {
  const key = (await readFile(path, 'utf8')).trim();
  assert.match(key, /^0x[0-9a-f]{64}$/i, 'Payer key file must hold one 0x-prefixed 32-byte hex key');
  return key;
};

export const requirements = ({ network, asset, payTo }) => ({
  scheme: 'exact', network, amount: AMOUNT, asset, payTo, maxTimeoutSeconds: 60,
  extra: { assetTransferMethod: 'eip3009', name: 'USDC', version: '2' }
});

// What the agreement (and so the receipt) commits to. nonce names the rule: the EIP-3009 nonce is the receipt metadata hash.
export const agreementPayment = ({ network, asset, payTo, payer }) => ({
  protocol: 'x402', x402Version: 2, scheme: 'exact', network, asset, amount: AMOUNT, payTo, payer,
  assetTransferMethod: 'eip3009', nonce: 'receipt-metadata-hash'
});

// The EIP-3009 nonce is the 32 bytes of the receipt's metadata hash.
export const nonceOf = receipt => '0x' + receipt.metadata_hash.slice('sha256:'.length);

// `auth` is the wire form (decimal strings). Client A signs this, the stand-in facilitator verifies it.
export const typedData = ({ chainId, asset, name, version }, auth) => ({
  domain: { name, version, chainId, verifyingContract: asset },
  types: {
    TransferWithAuthorization: [
      { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }
    ]
  },
  primaryType: 'TransferWithAuthorization',
  message: {
    from: auth.from, to: auth.to, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter),
    validBefore: BigInt(auth.validBefore), nonce: auth.nonce
  }
});

export const abi = parseAbi([
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)'
]);

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function chainReads({ rpc, asset, testnet }) {
  const client = createPublicClient({ transport: http(rpc, { timeout: 30_000 }) });
  const read = (functionName, args) => client.readContract({ address: asset, abi, functionName, args });
  return {
    balanceOf: account => read('balanceOf', [account]),
    nativeBalance: address => client.getBalance({ address }),
    gasPrice: () => client.getGasPrice(),
    // A public RPC can lag a block behind the facilitator, so on testnet a false answer is asked again.
    async authorizationState(authorizer, nonce) {
      for (let attempt = 1; ; attempt++) {
        if (await read('authorizationState', [authorizer, nonce])) return true;
        if (!testnet || attempt === 3) return false;
        await wait(2000);
      }
    },
    // AuthorizationUsed by both topics, then the transaction, then the asset's Transfer logs in it.
    // Public RPCs cap the range of getLogs (seen: 200 on sepolia.base.org, 100 elsewhere), so the search walks back
    // in windows of 100 blocks, 5000 blocks at most. Windows touch without overlap; none starts below `end`.
    // A load-balanced RPC can answer from a node a block or two behind, so on testnet a miss or error is asked again.
    async findSettlement(authorizer, nonce) {
      const search = async () => {
        const latest = await client.getBlockNumber({ cacheTime: 0 }), end = latest > 4999n ? latest - 4999n : 0n;
        for (let to = latest, from; to >= end; to = from - 1n) {
          from = to - 99n > end ? to - 99n : end;
          const [log] = await client.getLogs({
            address: asset, event: getAbiItem({ abi, name: 'AuthorizationUsed' }), args: { authorizer, nonce },
            fromBlock: from, toBlock: to
          });
          if (!log) continue;
          const receipt = await client.getTransactionReceipt({ hash: log.transactionHash });
          const transfers = parseEventLogs({ abi, eventName: 'Transfer', logs: receipt.logs })
            .filter(entry => same(entry.address, asset)).map(entry => entry.args);
          return { transaction: receipt.transactionHash, blockNumber: Number(receipt.blockNumber), status: receipt.status, transfers };
        }
        return null;
      };
      for (let attempt = 1; ; attempt++) {
        if (!testnet) return search();
        let found, failure;
        try { found = await search(); } catch (error) { failure = error; }
        if (found) return found;
        if (attempt === 3) { if (failure) throw failure; return null; }
        await wait(2000);
      }
    }
  };
}

// verify.py hardcodes these hashes so it needs no keccak. They are recomputed here so they cannot drift.
export function checkVerifyConstants(source) {
  const hash = text => keccak256(toHex(text));
  const expected = {
    AUTHORIZATION_STATE_SELECTOR: hash('authorizationState(address,bytes32)').slice(0, 10),
    AUTHORIZATION_USED_TOPIC: hash('AuthorizationUsed(address,bytes32)'),
    TRANSFER_TOPIC: hash('Transfer(address,address,uint256)')
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(source.match(new RegExp(`^${name} = "(0x[0-9a-f]+)"`, 'm'))?.[1], value, `verify.py ${name} drifted`);
  }
}
