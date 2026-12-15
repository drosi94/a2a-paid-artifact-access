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

The [fixture server](interop/server.mjs) implements just the A2A 1.0 JSON-RPC GetTask exchange used here. The offer, payment simulation, clock, resource path and revision header are local conventions. The fixture starts with a completed task. It measures new task submissions and settlement requests. The record is unsigned and settlement is simulated. Independent implementations have yet to run this experiment.

## Bring a second implementation

For a receipt verifier, bind the seller, tenant, buyer, task, artifact, revision, digest, purchase reference, retrieval path and deadline from the agreement before settlement. Hash the [report](interop/report.txt) as raw bytes, including its final LF. A changing URL is outside that digest. Check changed bytes, a different revision, a different principal and the closed window separately. The example trusts the saved agreement. An external verifier can test how to authenticate it.

For a replacement client, run `node interop/run.mjs ./your-client.py` with a trusted Python adapter. The harness invokes it with the loopback origin as its first argument. Standard input contains one JSON object with `agreement`, `principal`, `tenant` and a synthetic `token`. Return one JSON object on standard output with the `outcome`, `task` and, on success, `sha256` fields shown in the run record. Do not copy the report into your client or trust a digest returned alongside the download.

Please share a link to a reproducible run in [the discussion](https://github.com/a2aproject/A2A/discussions/2647), along with which parts of the agreement your implementation had to learn outside A2A. Use synthetic data only.
