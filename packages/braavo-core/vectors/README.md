# Relay contract golden vectors

`relay-contract.json` is the single, generated source of truth for the relay/daemon contract
(BRA-115, Rust plan phase 0). It is produced from the zod schemas in `src/relay-protocol.ts` and
`RUN_STATUSES` in `src/run-status.ts` by `src/contract-vectors.ts`.

- **Regenerate** after a deliberate contract change: `UPDATE_VECTORS=1 pnpm --filter @braavo/core test`.
  The diff of this file is the contract change; review it like an API change.
- **Consumers** replay every section with their own implementation and must reproduce each case:
  platform API (`packages/api/src/modules/relay/__tests__/contract-vectors.test.ts`), this package,
  `@ai-company-os/core` (`run-status-parity.test.ts`), the CLI and the desktop app (each keeps a copy
  of this file; its `digest` field is the sha256 of the body so a hand-edited or stale copy is caught),
  later mobile and the Rust crates.
- **Order of change:** contract change here first (platform PR), clients second.
- Sections: `constants` · `registration` · `sessionEvents` · `commands` · `redactText` ·
  `redactStructured` · `redactEvents` · `redactCommands` · `includedTypes` · `deliverable` ·
  `daemonSession` (relay session reuse and re-registration after a 404, BRA-095).
- **Two redaction profiles** (`redactText[].server` / `.client`): the relay `redact()` (API, this package) and
  the send-side `redactClient()` (CLI, desktop), which also folds `+ / =` into the opaque run. Cases named
  `PROFILES DIFFER` show where they diverge on purpose; whether to unify is a pending product decision.
- **Server-only sections** (clients need not implement them): `includedTypes`, `deliverable`.
- Secret-shaped strings inside are fabricated test fixtures, not credentials.
