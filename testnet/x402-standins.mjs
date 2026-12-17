// STAND-INS for offline x402 runs only. One ledger behind a facilitator (/facilitator/*) and a JSON-RPC
// endpoint (/chain). They model only the USDC calls this fixture makes. Never mounted with --testnet.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, toHex, verifyTypedData
} from 'viem';
import { CHAINS, abi, same, typedData } from './payment.mjs';

const FACILITATOR = '0x' + 'fa'.repeat(20); // lower case, so it keys `native`
const sha = text => '0x' + createHash('sha256').update(text).digest('hex');

async function readJson(req) {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 1 << 20) throw new RangeError('Oversized stand-in request');
  }
  return JSON.parse(text);
}

export function x402Standins({ payer }) {
  const { network, chainId, asset } = CHAINS.offline;
  const balances = new Map([[payer.toLowerCase(), 1_000_000n]]); // 1.00 test USDC
  const native = new Map([[FACILITATOR, 10n ** 18n]]); // 1 ETH for the facilitator's gas
  const used = new Set(), logs = [], receipts = new Map();
  let block = 100n;
  const key = (authorizer, nonce) => `${authorizer}:${nonce}`.toLowerCase();

  // The /verify checks of the exact/EVM scheme. Returns an invalidReason, or null when the payment would settle.
  async function invalid({ paymentPayload: p, paymentRequirements: r }) {
    try {
      const a = p.payload.authorization, now = BigInt(Math.floor(Date.now() / 1000));
      if (p.x402Version !== 2) return 'invalid_x402_version';
      if (r.scheme !== 'exact' || p.accepted.scheme !== 'exact') return 'invalid_scheme';
      if (r.network !== network || !same(r.asset, asset)) return 'invalid_network';
      if (!isDeepStrictEqual(p.accepted, r)) return 'invalid_payment_requirements';
      const signed = typedData({ chainId, asset, ...r.extra }, a);
      // viem throws on some malformed signatures (e.g. "Point is not on curve"): unverifiable either way.
      const verified = await verifyTypedData({ address: a.from, signature: p.payload.signature, ...signed }).catch(() => false);
      if (!verified) return 'invalid_exact_evm_payload_signature';
      if ((balances.get(a.from.toLowerCase()) ?? 0n) < signed.message.value) return 'insufficient_funds';
      if (!same(a.to, r.payTo)) return 'invalid_exact_evm_payload_recipient_mismatch';
      if (a.value !== r.amount) return 'invalid_exact_evm_payload_authorization_value_mismatch';
      if (now < signed.message.validAfter) return 'invalid_exact_evm_payload_authorization_valid_after';
      if (now >= signed.message.validBefore) return 'invalid_exact_evm_payload_authorization_valid_before';
      // transferWithAuthorization would revert on a used nonce.
      return used.has(key(a.from, a.nonce)) ? 'invalid_transaction_state' : null;
    } catch { return 'invalid_payload'; }
  }

  async function settle(body) {
    const reason = await invalid(body);
    const a = body.paymentPayload?.payload?.authorization ?? {};
    if (reason) return { success: false, errorReason: reason, payer: a.from, transaction: '', network };
    const { from, to, value, nonce } = a;
    used.add(key(from, nonce));
    balances.set(from.toLowerCase(), balances.get(from.toLowerCase()) - BigInt(value));
    balances.set(to.toLowerCase(), (balances.get(to.toLowerCase()) ?? 0n) + BigInt(value));
    const transaction = sha(key(from, nonce)), blockNumber = toHex(++block);
    const base = { address: asset, blockNumber, blockHash: sha('block ' + block), transactionHash: transaction, transactionIndex: '0x0', removed: false };
    // FiatToken emits AuthorizationUsed, then Transfer.
    const entries = [
      { ...base, logIndex: '0x0', data: '0x', topics: encodeEventTopics({ abi, eventName: 'AuthorizationUsed', args: { authorizer: from, nonce } }) },
      {
        ...base, logIndex: '0x1', topics: encodeEventTopics({ abi, eventName: 'Transfer', args: { from, to } }),
        data: encodeAbiParameters([{ type: 'uint256' }], [BigInt(value)])
      }
    ];
    logs.push(...entries);
    block += 250n; // the chain moves on: the settlement is not in the newest window of a client's search
    receipts.set(transaction, {
      transactionHash: transaction, transactionIndex: '0x0', blockHash: base.blockHash, blockNumber, from: FACILITATOR, to: asset,
      status: '0x1', type: '0x2', gasUsed: '0x5208', cumulativeGasUsed: '0x5208', effectiveGasPrice: '0x1',
      contractAddress: null, logsBloom: '0x' + '00'.repeat(256), logs: entries
    });
    return { success: true, payer: from, transaction, network };
  }

  const at = tag => !tag || tag === 'latest' ? block : BigInt(tag);
  function chain({ method, params }) {
    if (method === 'eth_chainId') return toHex(chainId);
    if (method === 'eth_blockNumber') return toHex(block);
    if (method === 'eth_gasPrice') return toHex(1_000_000_000n);
    if (method === 'eth_getBalance') return toHex(native.get(params[0].toLowerCase()) ?? 0n);
    if (method === 'eth_getTransactionReceipt') return receipts.get(params[0]) ?? null;
    if (method === 'eth_call') {
      const [{ to, data, input }] = params;
      if (!same(to, asset)) throw new RangeError('Unknown contract');
      const { functionName, args } = decodeFunctionData({ abi, data: data ?? input });
      const result = functionName === 'balanceOf' ? balances.get(args[0].toLowerCase()) ?? 0n : used.has(key(...args));
      return encodeFunctionResult({ abi, functionName, result });
    }
    if (method === 'eth_getLogs') {
      const [{ address, topics = [], fromBlock, toBlock }] = params;
      // The tightest cap seen on public RPCs.
      if (at(toBlock) - at(fromBlock) > 99n) throw Object.assign(new Error('eth_getLogs is limited to a 100 range'), { code: -32614 });
      return logs.filter(log => [address].flat().some(a => same(log.address, a)) &&
        BigInt(log.blockNumber) >= at(fromBlock) && BigInt(log.blockNumber) <= at(toBlock) &&
        topics.every((topic, i) => topic === null || same(log.topics[i], topic)));
    }
    throw Object.assign(new Error('Method not found'), { code: -32601 });
  }

  // Resolves true when the request belonged to a stand-in route.
  return async function handle(req, res) {
    const route = req.method + ' ' + new URL(req.url, 'http://standin').pathname;
    const json = value => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (route === 'GET /facilitator/supported') {
      json({ kinds: [{ x402Version: 2, scheme: 'exact', network }], extensions: [], signers: { 'eip155:*': [FACILITATOR] } });
    } else if (route === 'POST /facilitator/verify') {
      const body = await readJson(req), reason = await invalid(body);
      json({ isValid: !reason, ...(reason && { invalidReason: reason }), payer: body.paymentPayload?.payload?.authorization?.from });
    } else if (route === 'POST /facilitator/settle') {
      json(await settle(await readJson(req)));
    } else if (route === 'POST /chain') {
      const { id, ...call } = await readJson(req);
      try { json({ jsonrpc: '2.0', id, result: chain(call) }); }
      catch (error) { json({ jsonrpc: '2.0', id, error: { code: error.code ?? -32000, message: error.message } }); }
    } else return false;
    return true;
  };
}
