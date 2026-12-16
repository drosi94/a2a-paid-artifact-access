"""Check the seven generated receipt cases offline with the pinned AER-1 kit."""

import base64
import hashlib
import json
from pathlib import Path
import sys


# These values come from the buyer's saved copy before any recovery attempt.
# The receipt being checked cannot supply its own expected values.
EXPECTED_ID = "68b5ad5d-f58f-48ae-ad94-d2f45bf48321"
EXPECTED_METADATA = "sha256:e670855e33fe9ab5c17b212ee432b34da4c0c38a6c49a9cd7ced22686eeb36ca"
# https://zambo.dev/aer1/corpus.json, kit 1.6.2, downloads/base/conformance.py
RUNNER_SHA256 = "6c6470d329b0be93eaa7e36668c1ff3b379a94cde0a076434ca8b58b46a61d7c"


def load_checker(path):
    # Check the exact file we will run. Never fetch or install a dependency.
    source = path.read_bytes()
    if hashlib.sha256(source).hexdigest() != RUNNER_SHA256:
        raise ValueError("Expected AER-1 kit 1.6.2 base/conformance.py")
    scope = {"__name__": "aer1_reference", "__file__": str(path)}
    exec(compile(source, str(path), "exec"), scope)
    return scope["check"]


def evaluate(case, check):
    receipt = case["record"]
    failures = check(receipt)
    id_verdict = "matched" if receipt["id"] == EXPECTED_ID else "mismatched"
    item = {
        "name": case["name"],
        "structure": "failed" if failures else "passed",
        "id_verdict": id_verdict,
    }
    if failures:
        return {**item, "outcome": "invalid-receipt", "errors": failures}

    agreement = json.loads(base64.b64decode(receipt["canonical_bytes"], validate=True))
    plaintext = base64.b64decode(case["recovered"], validate=True)
    file_matches = hashlib.sha256(plaintext).hexdigest() == agreement["sha256"]
    item["matches_presented_agreement"] = file_matches
    if id_verdict != "matched":
        outcome = "wrong-id"
    elif receipt["metadata_hash"] != EXPECTED_METADATA:
        outcome = "commitment-mismatch"
    elif not file_matches:
        outcome = "digest-mismatch"
    else:
        outcome = "verified"
    return {**item, "outcome": outcome}


def main():
    check = load_checker(Path(sys.argv[1]))
    data = json.load(sys.stdin)
    cases = [evaluate(case, check) for case in data["vectors"]]
    expected = [
        ("original", "verified"),
        ("swapped-file", "digest-mismatch"),
        ("missing-final-lf", "digest-mismatch"),
        ("changed-output", "invalid-receipt"),
        ("changed-metadata", "invalid-receipt"),
        ("different-id", "wrong-id"),
        ("rehashed-receipt-and-file", "commitment-mismatch"),
    ]
    if [(c["name"], c["outcome"]) for c in cases] != expected:
        raise ValueError(cases)
    if not cases[-1]["matches_presented_agreement"]:
        raise ValueError("Replacement must match its own rewritten agreement")
    if data["damagedCiphertext"] != "authentication-failed":
        raise ValueError("Damaged ciphertext reached the receipt layer")
    print(json.dumps({
        "fixture": "synthetic-report-v1",
        "kit": "1.6.2",
        "reference_sha256": RUNNER_SHA256,
        "expected_id": EXPECTED_ID,
        "expected_metadata_hash": EXPECTED_METADATA,
        "damaged_ciphertext": data["damagedCiphertext"],
        "receipt_checks": cases,
    }, indent=2))


if __name__ == "__main__":
    main()
