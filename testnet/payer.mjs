// Creates the testnet payer key if it is missing (mode 0600, never overwritten, never printed), then shows
// the address and its USDC balance on Base Sepolia.  node testnet/payer.mjs [--key <path>] [--rpc <url>]
import { writeFile } from 'node:fs/promises';
import { formatUnits } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { CHAINS, KEY_FILE, chainReads, readKey } from './payment.mjs';

const args = process.argv.slice(2);
const arg = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const path = arg('--key') ?? KEY_FILE;
const { asset, rpc } = { ...CHAINS.testnet, ...(arg('--rpc') && { rpc: arg('--rpc') }) };

await writeFile(path, generatePrivateKey() + '\n', { mode: 0o600, flag: 'wx' })
  .catch(error => { if (error.code !== 'EEXIST') throw error; });
const { address } = privateKeyToAccount(await readKey(path));
console.log(`Payer address: ${address}`);
const balance = await chainReads({ rpc, asset, testnet: true }).balanceOf(address).catch(error => {
  process.stderr.write(`Could not read the balance: ${error.shortMessage ?? error.message.split('\n')[0]}\n`);
  process.exit(1);
});
console.log(`USDC balance on Base Sepolia: ${formatUnits(balance, 6)}`);
console.log('Test USDC comes from https://faucet.circle.com');
