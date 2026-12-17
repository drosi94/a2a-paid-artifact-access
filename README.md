# Recovering a paid A2A artifact

A discussion draft by [AstroCode LP](https://astrocode.tech/) and [StellarFirm.ai](https://stellarfirm.ai/).

[Illustrated walkthrough](https://drosi94.github.io/a2a-paid-artifact-access/) · [Draft](proposal.md) · [A2A issue #2646](https://github.com/a2aproject/A2A/issues/2646) · [Discussion #2647](https://github.com/a2aproject/A2A/discussions/2647)

## Reproduce the interrupted purchase

The seller promises seven days of access to a report. A temporary link lasts ten minutes. The seller records a simulated payment and drops the connection before acknowledging it. Can a different client recover the exact report an hour later?

Use Node.js 24+ and Python 3.10+ with the standard libraries. The test listens on a random loopback port, uses synthetic credentials and makes no external calls. No wallet, account, installation step or real payment is needed.

```sh
git clone https://github.com/drosi94/a2a-paid-artifact-access.git
cd a2a-paid-artifact-access
node interop/run.mjs
```

Set `PYTHON` to a Python executable if your system uses a different name from `python3`. The process exits nonzero on any failed assertion. On success it prints the [run record](interop/results.json). On macOS or Linux, compare it with `node interop/run.mjs | diff -u interop/results.json -`. [GitHub Actions](https://github.com/drosi94/a2a-paid-artifact-access/actions/workflows/recovery.yml) runs the same check.

## What happens

1. [Client A, JavaScript](interop/buyer.mjs), reads a completed task with JSON-RPC GetTask. It checks the [agreement](interop/agreement.json) and saves the stable location and expected SHA-256 before sending the only settlement request. The server closes the socket without a response.
2. The [test harness](interop/run.mjs) advances a simulated clock one hour. A separate ten-minute control URL now returns 410. The task always references the stable URL.
3. [Client B, Python](interop/recover.py), starts in a separate process with the saved agreement, the local origin and a fresh credential mapped to the same buyer. It checks the task and artifact, fetches the report using the stable address, and compares the reported revision and actual bytes to the agreement. It receives no settlement response, original credential or original file.
4. The harness challenges both clients' assumptions and server access control. After task removal the seller still checks the purchase independently. At exactly seven days the authorized buyer loses access. Other buyers cannot tell whether the window has expired.

The [fixture server](interop/server.mjs) implements just the A2A 1.0 JSON-RPC GetTask exchange used here. The offer, payment simulation, clock, resource path and revision header are local conventions. The fixture starts with a completed task. It measures new task submissions and settlement requests. The record is unsigned and settlement is simulated. [Brennan Zambo reproduced all 16 scenarios](https://github.com/a2aproject/A2A/issues/2646#issuecomment-7733075827) using the same clients.

## Bring a second implementation

For a receipt verifier, bind the seller, tenant, buyer, task, artifact, revision, digest, purchase reference, retrieval path and deadline from the agreement before settlement. Hash the [report](interop/report.txt) as raw bytes, including its final LF. A changing URL is outside that digest. Check changed bytes, a different revision, a different principal and the closed window separately. The example trusts the saved agreement. An external verifier can test how to authenticate it.

For a replacement client, run `node interop/run.mjs ./your-client.py` with a trusted Python adapter. The harness invokes it with the loopback origin as its first argument. Standard input contains one JSON object with `agreement`, `principal`, `tenant` and a synthetic `token`. Return one JSON object on standard output with the `outcome`, `task` and, on success, `sha256` fields shown in the run record. Do not copy the report into your client or trust a digest returned alongside the download.

Please share a link to a reproducible run in [the discussion](https://github.com/a2aproject/A2A/discussions/2647), along with which parts of the agreement your implementation had to learn outside A2A. Use synthetic data only.

## Can a recovered file match the wrong receipt?

This separate [run record](interop/receipt-results.json) tests one pre-existing report. The buyer retains the receipt ID and metadata hash independently before recovery. The [JavaScript fixture](interop/receipt.mjs) records the exact UTF-8 bytes of [the ten-field agreement](interop/agreement.json) as the output of a synthetic tool. The agreement contains the plaintext report digest. This keeps the report itself out of the receipt. The fixed ID, timestamp and parties are synthetic.

The [Python harness](interop/check-receipts.py) uses the [AER-1 kit 1.6.2](https://zambo.dev/aer1/corpus.json) base runner's `check` function for the structure of each receipt. It separately compares the expected ID, saved metadata hash and SHA-256 of the decrypted file. The expected values are fixed in the buyer's test code. This assumes a trusted copy of the buyer's record.

| Challenge | Observed outcome |
| --- | --- |
| Original file | Verified |
| Valid encryption of a different report, or final LF removed | Decryption succeeds. File digest differs. |
| Changed agreement or tool scope with stale hashes | Receipt check fails |
| Different ID with consistent hashes | Buyer detects the ID mismatch |
| Both file and agreement replaced, both hashes recomputed, same ID | Receipt structure passes. The new file matches the new agreement. The buyer's saved metadata hash catches the substitution. |
| Damaged ciphertext | AES-GCM authentication fails before the file check |

To reproduce, download the pinned reference runner once and review it. The harness checks its SHA-256 against the [published manifest](https://zambo.dev/aer1/corpus.json) value embedded in the harness before running it. After setup the checks work offline.

```sh
runner="$(mktemp)"
curl -fsSL https://zambo.dev/aer1/corpus/v1.6.2/base/conformance.py -o "$runner"
node interop/receipt.mjs | python3 -I interop/check-receipts.py "$runner" > actual-receipts.json
diff -u interop/receipt-results.json actual-receipts.json
```

These seven receipt cases and one ciphertext control are separate from the 16 recovery scenarios. The test uses an ephemeral local AES-GCM key. It performs no settlement, wallet action, Walrus upload or Seal grant. It checks consistency against a prior commitment. The experiment does not establish who issued the record, when it was issued, whether the buyer accepted the work, or whether payment occurred. The receipt format follows [draft-zambo-aer1-26](https://datatracker.ietf.org/doc/html/draft-zambo-aer1-26). This is a focused interoperability check, with no claim of full conformance.

## Does recovery hold on public testnets with a second device key?

The [testnet fixture](testnet/run.mjs) repeats the interrupted purchase with the report encrypted by [Seal](https://github.com/MystenLabs/seal) and stored on [Walrus](https://github.com/MystenLabs/walrus). Client A reads the offer, saves the receipt ID and metadata hash to `buyer-anchor.json`, and only then sends the one settlement request. The seller records the charge and drops the socket. [Client B](testnet/client-b.mjs) runs in a separate process with the purchase reference, the buyer's account descriptor and its own device key. It never sees Client A's key, the file, the agreement or a settlement response.

The buyer is a Sui 1-of-2 multisig address over two device keys. Each client signs as the buyer with its own key. No transaction is submitted and no funds are held. The limit: Client B's public key has to be part of the buyer address before the purchase.

The [record of 16 December 2026](testnet/record/run-record.json) was written by `node testnet/run.mjs --testnet` at commit `3a6276e` against Sui Testnet, Walrus Testnet and the Seal Testnet key service.

| Challenge | Observed outcome |
| --- | --- |
| Client B recovers with its own key and the saved anchor | Verified. Decrypted bytes match the report and the saved metadata hash. |
| Seller swaps file and agreement, keeps the receipt ID, recomputes every hash | Receipt structure passes. The saved metadata hash catches it. |
| Same swap, Client B has no saved hash | Accepted as `unanchored`. This is the gap the anchor closes. |
| Client B's device key signs as its own address | Seller answers 404. The key service refuses the key. |
| Unrelated key, or no credentials | 404 and 401 from the seller. The key service refuses the key. |

Counters after the run: one settlement request, one simulated charge, no task submission. Check the committed bundle without any network access. The only trusted input is `buyer-anchor.json`.

```sh
cd testnet/record
sha256sum -c SHA256SUMS
python3 -I verify.py
```

`verify.py` re-evaluates both receipts and both recovered files against the anchor, and also expects a truncated copy of the report to fail. Pass `--reference /path/to/conformance.py` to add the pinned AER-1 kit 1.6.2 runner's structure check. To produce a bundle of your own:

```sh
(cd testnet && npm ci)
node testnet/run.mjs            # offline, with stand-ins for Walrus and Seal
node testnet/run.mjs --testnet  # the public testnets
```

The offline mode replaces Walrus and the key service with [loopback stand-ins](testnet/standins.mjs) and is what GitHub Actions runs. The testnet mode needs no wallet: the public Walrus publisher stores the two small blobs for one epoch, so their URLs expire and the bundle keeps the ciphertext. Each run uses fresh keys, so receipt IDs and hashes differ between runs.

What this does not show. Settlement is simulated in the first record. In the paid record it settled on Base Sepolia, and nothing settled on Sui. Both clients ran on one machine. The seller is the loopback fixture, and the record is unsigned. The Seal policy is Mysten's public [owner-only demo package](https://github.com/MystenLabs/sui-move-bootcamp), with a threshold of one. As above, the experiment does not establish who issued the receipt or whether the buyer accepted the work.

### With an x402 payment

`--payment x402` replaces the simulated charge with an x402 v2 `exact` payment over EIP-3009. The file path does not change. The agreement gains a `payment` object naming the network, asset, amount, payee and the buyer's EVM payer address, so the metadata hash that Client A saves before paying commits to both the Sui recipient and the EVM payer. Client A signs the transfer authorization with the nonce set to that 32-byte metadata hash.

Client B then needs nothing from the seller to find the payment. It asks the chain whether its own payer address used the nonce that the presented receipt implies. For the original receipt it finds the transfer. For the swapped receipt it finds nothing and reports `payment-unbound`, even without a saved hash.

```sh
node testnet/run.mjs --payment x402   # offline, with a stand-in facilitator and chain
```

The [record of the paid run](testnet/record-x402/run-record.json) was written on 16 December 2026 by commit `896efbd`. It used Walrus, Seal and Sui testnets and an x402 v2 `exact` payment of 0.01 test USDC on Base Sepolia through the public PayAI facilitator `https://facilitator.payai.network`. The transaction is [0x7721...d41b](https://sepolia.basescan.org/tx/0x7721518922ad02665548c9a9a35ee853e04e37f7b9db4e664fb43ba619f8d41b). All 14 checks passed. One outcome is new compared with the first record: the swapped receipt without a saved hash gives `payment-unbound` from the chain alone. An earlier attempt at 08:37 UTC did not settle, because the gas wallet of the x402.org facilitator on Base Sepolia was empty. Nothing moved on chain, and the receipt ID of that attempt, `bde86b4b-0968-4a67-8b5d-b0e835de86cc`, is void.

PayAI settles through Multicall3, so the `to` address of the transaction is Multicall3 and not USDC. The checks read only the USDC `AuthorizationUsed` and `Transfer` logs. To check the committed record, offline first and then against the chain:

```sh
cd testnet/record-x402
sha256sum -c SHA256SUMS
python3 -I verify.py
python3 -I verify.py . --rpc https://base-sepolia-rpc.publicnode.com
```

The recorded `verify.py` predates the User-Agent fix. Its requests carry Python's default `Python-urllib` User-Agent, which `https://sepolia.base.org` rejects with HTTP 403, so it needs an RPC other than that one. The copy in `testnet/` now sends its own User-Agent.

For your own paid run, the payment settles in test USDC on Base Sepolia through a public facilitator. Run `node testnet/payer.mjs` to create a payer key file and print its address, fund that address from the [Circle faucet](https://faucet.circle.com), then run `node testnet/run.mjs --testnet --payment x402` at a terminal. Before anything is stored, the run checks that the payer holds enough test USDC and that a gas wallet the facilitator lists can pay for a transaction; `--facilitator <url>` picks another public facilitator. The run stops after the anchor is saved and continues only when you type `PAY`. If a step fails after the payment has settled, the run leaves `settled-but-incomplete.json` in the output folder with the anchor and the settlement transaction, so the payment can still be accounted for. Afterwards `python3 -I verify.py . --rpc https://sepolia.base.org` in the bundle checks the recorded transaction on chain.

Limits of this option: Seal access is not gated by the payment, so "payment unlocks the file" stays unverified, and nothing settles on Sui. The agreement asserts the link between the EVM payer and the Sui recipient, and neither key signs for the other. Using the metadata hash as the nonce is a convention of this fixture. The scheme lets the client choose the nonce, but a payment client that picks its own cannot follow it.
