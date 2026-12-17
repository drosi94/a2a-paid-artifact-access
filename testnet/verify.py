"""Check an evidence bundle offline. The only trusted input is buyer-anchor.json.

    python3 -I verify.py [bundle_dir] [--reference /path/to/conformance.py] [--rpc <url>]

Standard library only. Without --reference or --rpc it reads nothing outside the bundle.
--rpc asks that JSON-RPC endpoint about the x402 payment, if the bundle has one.
"""

import base64
import binascii
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

# https://zambo.dev/aer1/corpus.json, kit 1.6.2, downloads/base/conformance.py
RUNNER_SHA256 = "6c6470d329b0be93eaa7e36668c1ff3b379a94cde0a076434ca8b58b46a61d7c"
TEXT = ("created_at", "id", "output_hash", "provenance_class", "receipt_schema_version",
        "canonical_bytes", "metadata_hash", "verification_status")
# Keccak-256 hashes, hardcoded so this file needs no keccak. testnet/run.mjs recomputes them with viem.
AUTHORIZATION_STATE_SELECTOR = "0xe94a0102"  # authorizationState(address,bytes32)
AUTHORIZATION_USED_TOPIC = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5"  # AuthorizationUsed(address,bytes32)
TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"  # Transfer(address,address,uint256)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def check(receipt):
    """Our own structure check, the same rules as testnet/receipt.mjs. Not a conformance claim."""
    errors = [f"{k} must be a string" for k in TEXT if not isinstance(receipt.get(k), str)]
    tool = receipt.get("tool")
    tool = tool if isinstance(tool, dict) else {}
    errors += [f"tool.{k} must be a string" for k in ("name", "scope", "version")
               if not isinstance(tool.get(k), str)]
    if errors:
        return errors
    try:
        canonical = base64.b64decode(receipt["canonical_bytes"], validate=True)
    except (binascii.Error, ValueError):
        return ["canonical_bytes is not base64"]
    # Metadata keys in sorted order, nested tool keys as name, scope, version.
    block = {k: receipt[k] for k in TEXT[:5]}
    block["tool"] = {k: tool[k] for k in ("name", "scope", "version")}
    text = json.dumps(block, separators=(",", ":"), ensure_ascii=False)
    if receipt["output_hash"] != "sha256:" + sha256(canonical):
        errors.append("output_hash does not match canonical_bytes")
    if receipt["metadata_hash"] != "sha256:" + sha256(text.encode("utf-8")):
        errors.append("metadata_hash does not match the metadata")
    return errors


def evaluate(receipt, recovered, anchor):
    """Same precedence as interop/check-receipts.py. anchor=None means no saved hash."""
    errors = check(receipt)
    if errors:
        return {"structure": "failed", "outcome": "invalid-receipt", "errors": errors}
    agreement = json.loads(base64.b64decode(receipt["canonical_bytes"]))
    matches = sha256(recovered) == agreement["sha256"]
    if anchor is None:
        id_verdict = "unanchored"
    else:
        id_verdict = "matched" if receipt["id"] == anchor["receiptId"] else "mismatched"
    if id_verdict == "mismatched":
        outcome = "wrong-id"
    elif anchor is not None and receipt["metadata_hash"] != anchor["metadataHash"]:
        outcome = "commitment-mismatch"
    elif not matches:
        outcome = "digest-mismatch"
    else:
        outcome = "verified" if anchor is not None else "unanchored"
    return {"structure": "passed", "id_verdict": id_verdict,
            "matches_presented_agreement": matches, "outcome": outcome}


def word(value):
    return "0x" + value.lower().removeprefix("0x").rjust(64, "0")


def rpc_call(url, method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    headers = {"Content-Type": "application/json", "User-Agent": "a2a-paid-artifact-access-verify/1"}
    request = urllib.request.Request(url, body, headers)
    with urllib.request.urlopen(request, timeout=30) as response:
        reply = json.load(response)
    if "error" in reply:
        raise ValueError(reply["error"])
    return reply["result"]


def onchain(rpc, terms, nonce, transaction):
    """The recorded transaction succeeded, used this nonce, and moved the agreed amount payer -> payTo."""
    receipt = rpc_call(rpc, "eth_getTransactionReceipt", [transaction]) or {}
    logs = [([t.lower() for t in log["topics"]], log["data"]) for log in receipt.get("logs", [])
            if log["address"].lower() == terms["asset"].lower()]
    used = [AUTHORIZATION_USED_TOPIC, word(terms["payer"]), nonce.lower()]
    moved = [TRANSFER_TOPIC, word(terms["payer"]), word(terms["payTo"])]
    call = AUTHORIZATION_STATE_SELECTOR + word(terms["payer"])[2:] + nonce[2:]
    state = rpc_call(rpc, "eth_call", [{"to": terms["asset"], "data": call}, "latest"])
    return (receipt.get("status") == "0x1" and any(topics == used for topics, _ in logs)
            and any(topics == moved and int(data, 16) == int(terms["amount"]) for topics, data in logs)
            and int(state, 16) == 1)


def check_payment(here, anchor, agreement, rpc):
    """Returns (report, failures). The nonce rule: the EIP-3009 nonce is the original receipt's metadata hash."""
    record = json.loads((here / "payment-record.json").read_bytes())
    terms = anchor["payment"]
    nonce = "0x" + anchor["metadataHash"].removeprefix("sha256:")
    report = {"nonce": record["nonce"], "transaction": record["settleResponse"]["transaction"]}
    checks = {
        "payment: nonce is the anchored metadata hash": record["nonce"].lower() == nonce.lower(),
        "payment: agreement payment equals the anchored one": agreement["payment"] == terms,
        "payment: agreement names the anchored payer": terms["payer"] == anchor["payer"],
        "payment: record repeats the anchored terms": all(record[k] == terms[k] for k in
                                                          ("network", "asset", "amount", "payTo", "payer")),
        "payment: settled response is a success": record["settleResponse"]["success"] is True,
    }
    if rpc:
        try:
            confirmed = onchain(rpc, terms, nonce, record["settleResponse"]["transaction"])
        except (OSError, ValueError) as error:
            confirmed = False
            report["rpc_error"] = str(error)
        report["onchain"] = "confirmed" if confirmed else "not confirmed"
        checks["payment: chain confirms the transfer"] = confirmed
    return report, [name for name, ok in checks.items() if not ok]


def load_reference(path):
    # Check the exact file we will run. Never fetch or install anything.
    source = path.read_bytes()
    if sha256(source) != RUNNER_SHA256:
        raise ValueError("Expected AER-1 kit 1.6.2 base/conformance.py")
    scope = {"__name__": "aer1_reference", "__file__": str(path)}
    exec(compile(source, str(path), "exec"), scope)
    return scope["check"]


def option(argv, name):
    if name not in argv:
        return None
    at = argv.index(name)
    value = argv[at + 1]
    del argv[at:at + 2]
    return value


def main(argv):
    reference, rpc = option(argv, "--reference"), option(argv, "--rpc")
    reference = Path(reference) if reference else None
    here = Path(argv[0]) if argv else Path(__file__).resolve().parent

    def read(name):
        return (here / name).read_bytes()

    anchor = json.loads(read("buyer-anchor.json"))
    storage = json.loads(read("storage.json"))
    receipts = {n: json.loads(read(f"receipt-{n}.json")) for n in ("original", "replacement")}
    agreements = {n: json.loads(base64.b64decode(r["canonical_bytes"])) for n, r in receipts.items()}
    recovered = {n: read(f"recovered-{n}.bin") for n in receipts}
    ciphertext = {n: read(f"ciphertext-{n}.bin") for n in receipts}

    results, failures = {}, []

    def expect(name, condition):
        if not condition:
            failures.append(name)

    expect("anchor saved before settlement",
           anchor["savedBeforeSettlement"] is True and anchor["chargesAtSave"] == 0)
    for n in receipts:
        delivery = agreements[n]["delivery"]
        expect(f"{n}: recipient is the anchored buyer", agreements[n]["recipient"] == anchor["recipient"])
        expect(f"{n}: ciphertext digest", sha256(ciphertext[n]) == delivery["ciphertextSha256"]
               == storage[n]["ciphertextSha256"])
        expect(f"{n}: ciphertext size", len(ciphertext[n]) == delivery["ciphertextBytes"]
               == storage[n]["ciphertextBytes"])
        expect(f"{n}: blob id", delivery["blobId"] == storage[n]["blobId"])

    results["original"] = evaluate(receipts["original"], recovered["original"], anchor)
    expect("original verified", results["original"]["outcome"] == "verified")
    results["replacement"] = evaluate(receipts["replacement"], recovered["replacement"], anchor)
    results["replacement"]["without_anchor"] = evaluate(
        receipts["replacement"], recovered["replacement"], None)["outcome"]
    swapped = results["replacement"]
    expect("replacement commitment-mismatch", swapped["outcome"] == "commitment-mismatch")
    expect("replacement keeps the anchored id", swapped.get("id_verdict") == "matched")
    expect("replacement is internally consistent", swapped.get("matches_presented_agreement") is True)
    expect("replacement without anchor is unanchored", swapped["without_anchor"] == "unanchored")
    results["truncated"] = evaluate(receipts["original"], recovered["original"][:-1], anchor)
    expect("truncation digest-mismatch", results["truncated"]["outcome"] == "digest-mismatch")

    if "payment" in anchor:
        results["payment"], failed = check_payment(here, anchor, agreements["original"], rpc)
        failures += failed

    if reference:
        try:
            check_reference = load_reference(reference)
        except (OSError, ValueError) as error:
            print(f"Reference checker refused: {error}", file=sys.stderr)
            return 2
        results["reference"] = {}
        for n, receipt in receipts.items():
            errors = check_reference(receipt)
            results["reference"][n] = {"structure": "failed" if errors else "passed"}
            if errors:
                results["reference"][n]["errors"] = errors
            expect(f"reference accepts {n}", not errors)

    print(json.dumps({"anchor_receipt_id": anchor["receiptId"],
                      "anchor_metadata_hash": anchor["metadataHash"],
                      "results": results, "failed": failures, "passed": not failures}, indent=2))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
