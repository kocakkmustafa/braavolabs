# Single decision CSV v1 · GOZ-09 / EKP-04

Inherit paired-audit.md including OFF and actor-only access. No new grants.
Use authenticated JSON POST under /api/v1/approvals/paired over trusted TLS.
Keep the intended approval ID outside the file. Generate a new random 32-byte
challenge per download and retain its lowercase hex independently.

1. POST audit-export with exactly approvalId and challenge. Save the response
   bytes before any spreadsheet conversion. Treat the aliases as linkable.
2. Compute SHA-256 over the entire saved file, including final CRLF. POST
   audit-export/verify with the same independently retained selection and
   challenge plus sha256 (lowercase hex). Never trust a digest supplied with
   a file. No file upload. Require authenticated 200 and matches === true.
   Every verification regenerates the canonical bytes from a fresh protected
   read. Missing authority or evidence fails closed. Never resume an action.
3. A different challenge rejects an unchanged old file. Discard used challenges
   when checking freshness. Identical checks are repeatable. Hashes are public.
   A match establishes equality to the current projection for this selection,
   not issuance time, single use, offline authenticity or a device signature.

Coverage is exactly one committed receipt. No ordering or completeness claim
across events. Fixed ASCII subset of UTF-8, no BOM or quoting. Header and one
row each end CRLF. The previous column is sha256_ followed by lowercase SHA-256
of braavo.audit.csv.v1, LF, challenge, LF and the complete header including CRLF.
The chain column uses the same prefix and hashes the row through previous,
excluding the following comma. Fixed labels, prefixed lower hex references,
prefixed decimal UTC milliseconds and decision enum only. No raw action data.
EKP-04 can reuse the strict receiptV1 boundary for its own format.

Synthetic vector below uses paired-audit.md and 64 zero characters as challenge.
Restore CRLF on both lines when copying.

```csv
format,selection,receipt,tenant,actor,device,session,phone,run,approval,action,time_ms,decision,previous,chain
braavo_v1,single,ref_c33d2025bbeca226b7f3068083a80811,ref_ca065a8303b4bb785b10acfb91306483,ref_b3ea6eb80bf0aea36aa9e2ae06a8f4c0,ref_be096b57fc631ea82118d5462f0613ea,ref_7a5bb3267f5e06a7ef154c8796286b5a,ref_90b58135c47649aecccf9b2ac93c8b35,ref_a0c0ed64aa0036b8b144f834ad037be3,ref_daa467994bd4c1f418327bc2a7286057,ref_b580f56f1336dd73d61a4d83c2efeaf8,ms_1800000001000,APPROVED,sha256_25434af55fdef77ec91481cf3252b51031efd71cdd6ef28189cedca4efc13324,sha256_341eaf73c56410dba7ef6831b30540bfe86d37dc57d013c7d2cf2ee5dcf1ab1c
```

File SHA-256 f8ad3df7f4f9f5d27a32dbb38048f3f0c7f3d49233fa77a793e2b790f59e3a9b

## Ordered paired decisions CSV v2 · GOZ-09

Use the same download and verify POSTs, independent challenge, original
bytes and authenticated verification rules above. Replace approvalId with
approvalIds, an ordered array of 2 to 64 distinct already-known IDs. This
bounds database work per request. Longer streams are unavailable. Never
split or truncate them. A single receipt still uses v1.

Supply every link from position one through the current head for one
actor, tenant and company since the daily chain migration. The server
checks each receipt and restricted link, then reads the last ID again in
a new transaction for the independent head. Both POSTs verify the daily
chain before projecting rows. A concurrent append can invalidate a file.
On 404 discard the result and recheck selection and authority. No listing,
history before migration, Stop events, peer rights or general ledger claim.

UTC day is the Unix day of database append. Count resets on each occupied
day. File chaining follows v1 with the v2 header, braavo.audit.csv.v2 seed
domain and each previous row's chain as the next previous value. The file
chain can be recomputed publicly. Only the authenticated verification
binds it to the private database chain. Keep OFF.

Synthetic two-day example with the v1 zero challenge and CRLF restored.

```csv
format,position,utc_day,day_count,recorded_ms,receipt,approval,time_ms,decision,previous,chain
braavo_v2,1,21001,1,ms_1814486400000,ref_c33d2025bbeca226b7f3068083a80811,ref_daa467994bd4c1f418327bc2a7286057,ms_1800000001000,APPROVED,sha256_7347a424903549931d0463c4cbaa9f21724f9fe1ef7ceceed0cbcd6d65714e3d,sha256_45338c03056784c110cc2e5c5ad722ebb949aca1def65da3cb2f2199b802715a
braavo_v2,2,21002,1,ms_1814572800000,ref_4059e2d623691dfd0471a1e28b7d742f,ref_1b4fc9756fd915056f13b580fd912058,ms_1800000002000,REJECTED,sha256_45338c03056784c110cc2e5c5ad722ebb949aca1def65da3cb2f2199b802715a,sha256_baa6d91ba8539b1263114aa07054498c2109db0d24d8ecc41a3c6fd0c76a0e67
```

File SHA-256 b461d8de21fc7096043540802acb2adf8c1513edc882651ce47e4a99297c2d7d

## Decisions of a session CSV v1 · ONY-13

For a decision without a receipt: an approvalId that does not start with p16_.
Needs APPROVAL_SESSION_STAMP, which is OFF by default. While it is off the
answer stays 404. Same two POSTs, same challenge and verification rules, one
decision per file, only for the person who made it and only while that person
belongs to the company.

- channel: phone, web or unknown for a decision without a proof. desktop, cli,
  phone or watch for one that carried a proof.
- signed: not_signed or signed. not_signed means that the server read the
  channel from the session. It proves no device, and no permission rests on it.
- A control of an outside workflow that was answered with the key of the paired
  phone: signed, with the channel and the device of the grant that the phone
  signed for it. When that grant can no longer be read there is no file (404).
- device: a reference for a signed decision, otherwise none.
- session: a reference for a decision that is not signed, otherwise none. The
  same sign-in gives the same reference. A person and a workspace never share one.
- unknown and none: made before the switch, or on a phone that has no
  notifications and no key of its own, or on a desktop or command line without
  a proof. The file does not guess.

The seed domain is braavo.audit.session.csv.v1. The columns are
format,selection,tenant,actor,channel,signed,device,session,run,approval,time_ms,decision,previous,chain
