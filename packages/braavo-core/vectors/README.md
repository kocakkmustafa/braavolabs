# Relay contract golden vectors

`relay-contract.json` is the single, generated source of truth for the relay/daemon contract
(BRA-115, Rust plan phase 0). It is produced from the zod schemas in `src/relay-protocol.ts`,
`RUN_STATUSES` in `src/run-status.ts` and the client profile in `src/redact-client.ts` by
`src/contract-vectors.ts`. Expectations for redaction, trimming and stripping are written by hand in the
generator, which throws when the implementation disagrees — it cannot silently absorb a contract change.

- **Regenerate** after a deliberate contract change: `UPDATE_VECTORS=1 pnpm --filter @braavo/core test`
  (ignored when `CI` is set). The diff of the JSON is the contract change; review it like an API change.
- **Integrity:** `relay-contract.json.sha256` holds `sha256sum` output for the exact file bytes. Clients copy
  both files; their test recomputes the hash of their copy and compares it with the sidecar (a language-neutral
  check, no canonical-JSON rules needed).
- **Consumers** replay every section with their own implementation and must reproduce each case: platform API
  (`packages/api/src/modules/relay/__tests__/contract-vectors.test.ts`), this package, `@ai-company-os/core`
  (`run-status-parity.test.ts`), the CLI and the desktop app (each keeps a copy), later mobile and the Rust crates.
- **Order of change:** contract change here first (platform PR), clients second.
- **Sections:** `constants` · `registration` · `sessionEvents` · `commands` · `redactText` · `redactStructured` ·
  `redactEvents` · `redactCommands` · `includedTypes` · `deliverable` · `daemonSession` · `receipts` · `work`.
  - `daemonSession` is a **definition** (decision table for relay session reuse and re-registration after a 404,
    BRA-095), not code; each client implements it as a pure function and replays the rows.
  - Server-only sections (clients need not implement them): `includedTypes`, `deliverable`.
  - `receipts`: the additive types of `relay-commands-v2.md` (`sessionEvents`, `commands`), read by the v2 schemas only.
  - `work`: the shared work contract (`packages/api/src/modules/relay/work-contract.md`): `constants`, `stops`, `stoppedWork`,
    `events`, `commands`, `records`, `computerMessages`, `serverMessages`, `redactWork`, `rules`. Nothing accepts these types
    yet. The rows start from one full example for each type; every field is taken away once, set to `null` once where that is
    not allowed, and given the wrong forms of its kind. `rules` are the server's decisions (`src/work-rules.ts`) as tables: a
    client replays those it shows or predicts.
  - In `receipts` and `work` each row stands on one line.
- **Two redaction profiles** (`redactText[].server` / `.client`): the relay `redact()` (API, this package) and the
  send-side `redactClient()` (CLI, desktop), which also folds `+ / =` into the opaque run. Cases named
  `PROFILES DIFFER` show where they diverge on purpose; whether to unify is a pending product decision.
- **Semantics a non-JS implementation must reproduce** (all pinned by cases):
  - string lengths count Unicode **code points** (zod 4), not bytes and not UTF-16 units;
  - `trim` strips the JS whitespace set (NBSP, BOM U+FEFF, U+2028 …) but not U+200B;
  - unknown object fields are stripped, `null` is not "absent";
  - the redaction patterns use look-behind/look-ahead (not available in Rust's `regex` crate — use
    `fancy-regex` or hand-written scanning and prove it against these rows);
  - `output` is base64 → UTF-8 (lossy, U+FFFD) → redact → base64.
- **More semantics pinned or deliberately left open:**
  - `\s` in the `Bearer` pattern is the JS whitespace set (NBSP and BOM match, U+0085 does not); Rust's `\s` differs;
  - `datetime` is strict: seconds are required, `T` and `Z` must be upper case, the only offset is `Z` (optional fractional
    seconds; `+00:00` is rejected), and the date must exist (leap days are fine);
  - integers must be JS safe integers;
  - `$` in an id pattern is the end of the text, not the place before a last line break;
  - `output` with malformed base64 (unpadded, URL-safe alphabet, stray characters, `"!!!!"`) is **undefined**: Node decodes it
    leniently and no vector depends on it. Clients must not rely on it;
  - `KNOWN GAP` rows pin current behaviour that is a weakness. Today: the `Bearer` pattern has no `+ / =` in its class, so a
    base64-style token leaks its tail after the first `+`, and leaks entirely when `+` or `/` appears within its first 10
    characters. The rows show it for short values, where both profiles behave alike; on the server it holds for any length,
    while the client's generic opaque-run pattern still catches a Bearer value of 32+ characters that contains `+ / =`.
    Also, `lastOutcome` of a panel snapshot is free text of at most 40 characters that is not redacted (the daemon is trusted to
    fill it; `nextFireAt` is a strict datetime). Changing any of this is a deliberate contract change: fix the code, regenerate,
    review the row diff;
  - free text of the work contract that holds half a surrogate pair is refused. No row shows it, because strict JSON readers
    (Rust's `serde_json`) refuse the whole file then; each implementation tests it on its own;
  - a few strings in the JSON hold raw invisible characters (NBSP, BOM, U+2028, U+0085, U+200B, U+202E, U+2060, U+2068, U+2069, U+FE0F), because `JSON.stringify` does
    not escape them; the generator source writes them as `\u` escapes, and `.gitattributes` keeps the bytes intact;
- `redactEvents` / `redactCommands` rows use inputs on which both profiles agree; profile differences live only in `redactText`.
- `daemonSession` is a definition (decision table), replayed by clients through their own pure decision function.
- Boundary rows for the huge limits (`output` 200 000 base64 chars) are not stored in the file (size); consumers
  derive them from `constants.limits` (`maxOutputB64Len` valid, `+1` invalid).
- Secret-shaped strings inside are fabricated test fixtures, not credentials.
