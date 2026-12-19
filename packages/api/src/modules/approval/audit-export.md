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
