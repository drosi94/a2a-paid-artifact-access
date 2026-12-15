# A2A extension discussion — Recovering access to a paid artifact

**Proposed by [AstroCode LP](https://astrocode.tech/) and [StellarFirm.ai](https://stellarfirm.ai/) · Discussion draft**

An agent pays for a generated report. The connection drops after settlement but before the buyer receives access. The buyer reconnects through another A2A client. How can it retrieve the exact report it purchased without paying twice or asking the seller to run the task again?

For example, the seller promises access for a week, but each download link lasts ten minutes. Looking up the completed task may return a stale link. Can an authenticated buyer obtain fresh access without changing the task?

## Why this matters

An A2A task can identify a result. The [A2A x402 extension](https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2/spec.md) describes payment and settlement. Systems such as [s402 Unlock](https://www.s402-protocol.org/specification) describe how payment can unlock content. We want to test whether agents using different providers can share a small, interoperable way to recover access to a specific artifact after a disruption.

## Proposed behavior

1. **Discovery.** An Agent Card advertises an optional extension. Both agents opt in before relying on its guarantees. A client that cannot support the extension can decline without incurring a charge.
2. **Offer.** The seller identifies the task, artifact and immutable revision, a commitment to the protected bytes, the intended recipient, the payment reference and the time window for retrieval. The buyer checks the terms and obtains authorization before payment.
3. **Settlement and access.** The seller distinguishes payment confirmation from access availability. A buyer can tell whether access is pending, ready, expired or requires intervention. A payment reference alone never authorizes retrieval.
4. **Recovery.** An authenticated buyer can request the original result again within the agreed window. A retry resolves the same purchase without a second charge. A changed artifact or a different recipient cannot silently inherit access. If the result cannot be recovered, the provider returns an explicit failure and a remedy path.

Use existing A2A artifacts and extension metadata for this experiment. Keep these delivery outcomes separate from the core task lifecycle. The proposal does not prescribe a blockchain, storage provider, payment rail or key service. It makes no claim about the quality of the purchased work or whether a recipient can redistribute plaintext.

## First interoperability test

Use a synthetic report and two independently implemented clients. Interrupt delivery immediately after payment confirmation. Reconnect as the same buyer through the second client. Verify that only one payment was recorded, the buyer gets the original bytes, and access is denied to a different buyer presenting the same reference. Repeat with an expired offer and a changed artifact.

## Questions for maintainers

- Could existing payment and artifact extensions express this behavior through a shared profile, or is a separate extension warranted?
- Which identifiers must remain stable when the buyer changes clients?
- Would another implementation be interested in running the recovery test with us?

We would welcome feedback before specifying fields or requesting [experimental extension sponsorship](https://a2a-protocol.org/latest/topics/extension-and-binding-governance/).

[Discuss this proposal in A2A issue #2646](https://github.com/a2aproject/A2A/issues/2646)
