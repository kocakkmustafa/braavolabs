# G04 signed decisions and audit receipts v1

Synthetic interoperability vectors only. No route is enabled.

| Signed decision fixture | Expected committed receipt in audit-receipt-v1.json |
| --- | --- |
| proof.json | approved |
| proof-rejected.json | rejected |

Use only the fixture's **envelope** as the decision message. Reuse
`signedApproval.signingInput` and `verifySignature` from #584 unchanged.
The fixture input and public JWK are test data. Never accept a key or expected
fields from the caller. Verify against the pending action and active enrolled
key. The signed session is the origin. Resolve the separate authenticated
phone session from its server binding. A rejection also requires verification.

The backend must lock and recheck both live sessions, tenant membership,
key revocation, exact pending action, nonce and expiry at database time.
Claim once and persist the immutable audit record in the same transaction.
Return a receipt only after commit. A signature check alone, a mismatch,
expired session, replay or rollback produces no new receipt. No unsigned fallback.

## Receipt fields

Each example is a single response object. The outer approved/rejected
keys select examples and are never transmitted. The receipt is a read-only
server projection. It is neither signed by the device nor usable as authority.

- `protocol` is `braavo.decision-audit` and `version` is integer 1.
- `decision` is the committed APPROVED or REJECTED outcome. `decidedAtMs`
  is the database claim time in UTC epoch milliseconds, before grant expiry.
- Every Ref is an opaque, server-assigned 128-bit audit identifier encoded as
  32 lowercase hex characters. Keep mappings private, tenant-scoped and stable
  for the same audit subject. Never truncate or hash raw identities into refs.
- `receiptRef` identifies one immutable event. `actorRef` identifies the verified
  user, `deviceRef` the active device/key binding, `sessionRef` the origin and
  `phoneSessionRef` the distinct authorized phone session.
- `scope` contains only tenantRef, runRef, approvalRef and actionRef. Bind actionRef
  to the exact immutable action revision checked against the signed action hash.
- Reject unknown versions, extra fields and missing references. No raw IDs,
  signatures, session tokens, nonces, key material, action hashes, text or
  personal data in receipts. Never log the signed message. Resolve references
  only through authorized server reads.
