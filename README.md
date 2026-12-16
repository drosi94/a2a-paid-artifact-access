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
