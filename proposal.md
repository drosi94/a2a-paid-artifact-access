# Recovering access to a paid A2A artifact

**Discussion draft by [AstroCode LP](https://astrocode.tech/) and [StellarFirm.ai](https://stellarfirm.ai/)**

An agent buys seven days of access to a generated report. Its ten-minute download link expires after the connection drops. The seller has recorded payment, but the buyer never received confirmation. How can the buyer recover the same report from another client an hour later?

[Walk through the example](https://drosi94.github.io/a2a-paid-artifact-access/) · [Run the experiment](https://github.com/drosi94/a2a-paid-artifact-access#reproduce-the-interrupted-purchase) · [Discuss #2647](https://github.com/a2aproject/A2A/discussions/2647)

## Start with the existing protocol

[GetTask](https://a2a-protocol.org/v1.0.1/specification/#313-get-task) can return a completed task and its artifacts. A [file part](https://a2a-protocol.org/v1.0.1/specification/#416-part) can carry a stable, authenticated URL. The resource behind that URL can serve the bytes or provide fresh access. Reading a task should never trigger another purchase.

The unresolved question is what two implementations need to agree on to make that approach portable. A payment receipt can document settlement. It does not by itself authorize a download or identify the bytes the buyer agreed to buy.

## Proposed behavior

1. **Agree before payment.** The seller identifies the provider, tenant where applicable, task, artifact, revision, intended recipient, digest of the final file, purchase reference, retrieval window and a durable way to locate the purchase. The buyer saves the agreement and obtains authorization before paying. Recovery must still work when the client never receives the final payment response.
2. **Keep the clocks separate.** A temporary URL can expire before access rights do. Completed [tasks may be purged](https://a2a-protocol.org/v1.0.1/specification/#332-error-handling). Keep the task available through the promised period or provide an independently authorized purchase lookup for the rest of the window.
3. **Authenticate again.** A second client uses its own credentials. The provider verifies the same authorized recipient and tenant on every retrieval. A different buyer cannot use a copied purchase reference to obtain the report or learn about the purchase.
4. **Verify the original bytes.** For a single report, compare its revision and the digest of the downloaded bytes against the original agreement. A replacement URL alone cannot establish that the report is unchanged. For encrypted delivery, specify which bytes are protected and how the buyer verifies the final plaintext.
5. **Keep delivery separate from task state.** A completed task stays completed. After settlement, distinguish pending, available, expired and intervention required. A retry resolves the same purchase without another charge or task run. Tell authorized buyers how to seek a remedy if recovery fails.

## What the experiment shows

In a [local run](https://github.com/drosi94/a2a-paid-artifact-access/blob/main/interop/results.json), a JavaScript client lost its settlement response. A Python client retrieved matching bytes after the temporary link expired and again after task removal. The fixture recorded one simulated charge and zero new task submissions. Both the changed revision and altered file failed verification. The server denied another buyer, another tenant and a request without credentials. A temporary outage was recoverable. The access window closed at day seven.

This is one synthetic provider and two client programs. The test assumes a trusted agreement and a shared understanding of buyer identity. It does not establish cross-provider interoperability, cryptographic proof of settlement, guaranteed service availability, the quality of a report or control of plaintext after delivery.

## When would an extension help?

If a stable URL and existing payment terms are sufficient across implementations, document that pattern. If clients need independent agreement on the retrieval deadline, digest or delivery outcome, consider a small [artifact metadata profile](https://a2a-protocol.org/v1.0.1/specification/#462-extensions-points). The seller would advertise a versioned URI in its Agent Card. Each client would request it via A2A-Extensions on relevant A2A calls. A buyer relying on recovery would require explicit confirmation of the terms before payment, since an unsupported optional extension can be ignored.

The baseline adds no A2A method, task state or mandatory provider. It leaves settlement to mechanisms such as [A2A x402](https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2/spec.md). Systems such as [s402 Unlock](https://www.s402-protocol.org/specification) describe a way to control access to content. Recovery concerns the period after settlement.

## Questions for implementers

- Which information could your second client recover if the buyer never received the settlement response?
- Can your implementation honor the agreement after the task has been deleted?
- What, if anything, must be standardized beyond a stable URL and a verifiable purchase record?

[Review issue #2646](https://github.com/a2aproject/A2A/issues/2646) or [share a test result in discussion #2647](https://github.com/a2aproject/A2A/discussions/2647).
