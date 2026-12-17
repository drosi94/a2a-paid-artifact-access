// Testnet safety for --payment x402. Nothing here runs offline, and no flag skips the prompt.
import { createInterface } from 'node:readline/promises';
import { formatEther, formatUnits, isAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { AMOUNT, chainReads, readKey } from './payment.mjs';

const fail = reason => { process.stderr.write(reason + '\n'); process.exit(1); };

// The facilitator broadcasts the transfer and pays its gas. /supported names its signers by network key
// (`eip155:84532`) or namespace wildcard (`eip155:*`). Returns each applicable signer with its native balance and
// whether that covers 20 transfers at 100000 gas. No signer listed for the network: [] and the check is skipped.
export async function gasWallets(supported, network, reads) {
  const wildcard = network.split(':')[0] + ':*';
  const signers = Object.entries(supported?.signers ?? {}).filter(([key]) => key === network || key === wildcard)
    .flatMap(([, list]) => list).filter(address => typeof address === 'string' && isAddress(address));
  if (!signers.length) return [];
  const wants = 20n * await reads.gasPrice() * 100_000n;
  return Promise.all([...new Set(signers)].map(async address => {
    const balance = await reads.nativeBalance(address);
    return { address, balance, wants, enough: balance >= wants };
  }));
}

// Runs before anything is stored or uploaded. Returns the payer key.
export async function preflight({ keyPath, chain }) {
  const key = await readKey(keyPath).catch(error =>
    fail(error.code === 'ENOENT' ? `No payer key at ${keyPath}; run node testnet/payer.mjs first` : error.message));
  if (!process.stdin.isTTY) fail('A testnet payment needs a person at a terminal (stdin is not a TTY)');
  const supported = await fetch(chain.facilitator + '/supported', { redirect: 'error', signal: AbortSignal.timeout(30_000) })
    .then(response => response.ok ? response.json() : null, () => null);
  if (!supported?.kinds?.some(kind => kind.x402Version === 2 && kind.scheme === 'exact' && kind.network === chain.network)) {
    fail(`${chain.facilitator} does not list x402 v2 exact on ${chain.network}`);
  }
  const { address } = privateKeyToAccount(key);
  const reads = chainReads({ rpc: chain.rpc, asset: chain.asset, testnet: true });
  const balance = await reads.balanceOf(address).catch(error => fail('Could not read the payer balance: ' + error.shortMessage));
  if (balance < BigInt(AMOUNT)) fail(`Payer ${address} holds ${balance} USDC units, less than the ${AMOUNT} needed`);
  const wallets = await gasWallets(supported, chain.network, reads)
    .catch(error => fail('Could not read the facilitator gas wallet: ' + (error.shortMessage ?? error.message)));
  if (wallets.length && !wallets.some(wallet => wallet.enough)) {
    const held = wallets.map(wallet => `${wallet.address} holds ${formatEther(wallet.balance)} ETH`).join(', ');
    fail(`The facilitator's gas ${wallets.length > 1 ? 'wallets' : 'wallet'} ${held} on ${chain.network}, too little to send a transaction ` +
      `(wants at least ${formatEther(wallets[0].wants)} ETH). Wait for it to be topped up or pass --facilitator <url>.`);
  }
  return key;
}

// The anchor is already saved. Only the exact word PAY lets the run sign.
export async function confirm({ anchorPath, payer, payTo, amount }) {
  process.stderr.write(`Testnet payment\n  anchor ${anchorPath}\n  payer  ${payer}\n  payTo  ${payTo}\n  amount ${formatUnits(BigInt(amount), 6)} USDC\n`);
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await prompt.question('Type PAY to sign and send it: ');
  prompt.close();
  if (answer.trim() !== 'PAY') fail('Aborted: no payment was made');
}
