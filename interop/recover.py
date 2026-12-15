"""Client B. Recover a synthetic report using a saved agreement and fresh credentials."""

import hashlib
import http.client
import json
import re
import sys


def recover(origin, agreement, token, principal, tenant):
    if (principal, tenant) != (agreement["recipient"], agreement["tenant"]):
        return {"outcome": "recipient-mismatch", "task": "skipped"}

    match = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})", origin)
    path = agreement["retrievalPath"]
    if not match or int(match[1]) > 65535:
        raise ValueError("Expected the loopback fixture origin")
    if agreement["provider"] != "example-seller":
        raise ValueError("Unexpected provider")
    expected = f"/purchases/{agreement['purchaseRef']}/{agreement['artifactId']}"
    if path != expected or not re.fullmatch(r"/purchases/[\w-]+/[\w-]+", path):
        raise ValueError("Unexpected retrieval path")

    def request(method, target, payload=None):
        # Connect directly to the fixture. Never follow redirects or use a proxy.
        conn = http.client.HTTPConnection("127.0.0.1", int(match[1]), timeout=5)
        headers = {"Authorization": f"Bearer {token}"}
        if payload:
            headers.update({"A2A-Version": "1.0", "Content-Type": "application/json"})
        try:
            conn.request(method, target, payload, headers)
            response = conn.getresponse()
            return response.status, response.getheader("X-Artifact-Revision"), response.read()
        finally:
            conn.close()

    query = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "GetTask",
        "params": {"tenant": tenant, "id": agreement["taskId"]},
    }
    status, _, body = request("POST", "/rpc", json.dumps(query))
    if status != 200:
        raise ValueError("Task read failed")
    reply = json.loads(body)
    if reply["jsonrpc"] != "2.0" or reply["id"] != query["id"]:
        raise ValueError("Unexpected RPC response")

    if "error" in reply:
        if reply["error"]["code"] != -32001 or "result" in reply:
            raise ValueError("Unexpected task error")
        # A missing task leaves only the original locator. The seller checks access again.
        task = "missing"
    else:
        task = "found"
        result = reply["result"]
        artifact, = result["artifacts"]
        part, = artifact["parts"]
        if (
            result["id"] != agreement["taskId"]
            or result["status"]["state"] != "TASK_STATE_COMPLETED"
            or artifact["artifactId"] != agreement["artifactId"]
            or part["url"] != origin + path
        ):
            raise ValueError("Task does not match the saved agreement")

    status, revision, body = request("GET", path)
    if status in (401, 403, 404):
        return {"outcome": "denied", "task": task}
    if status in (410, 503):
        return {"outcome": "expired" if status == 410 else "unavailable", "task": task}
    if status != 200:
        raise ValueError("Unexpected retrieval response")
    if revision != agreement["revision"]:
        return {"outcome": "revision-mismatch", "task": task}
    digest = hashlib.sha256(body).hexdigest()
    if digest != agreement["sha256"]:
        return {"outcome": "digest-mismatch", "task": task}
    return {"outcome": "verified", "task": task, "sha256": digest}


if __name__ == "__main__":
    print(json.dumps(recover(sys.argv[1], **json.load(sys.stdin))))
