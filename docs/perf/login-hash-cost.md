# Login hash cost under load (YENI-16)

Measurement and decision note. No code change in this PR.

## Setup
- Script: `packages/api/scripts/bench-login-hash.mjs` (in-process, mimics the `bcrypt.compare` in the login path; no dependency added).
- Machine: shared dev machine, 10 cores, load average about 50-67 during the run (heavily oversubscribed). Absolute numbers are inflated; read them relatively.
- Node v26.9.0. 2 repetitions per concurrency level (low sample count; p95/p99 are indicative only).
- k6 was not installed; `packages/api/load/k6-login.js` is added unrun (local/private target only). Login is rate limited to 10 requests per 15 min per IP, so the scenario is only meaningful on a local environment with that limit relaxed (do not change the limit in code).
- Native `bcrypt` / `argon2` packages: not measured (not installable under this task). `node:crypto` scrypt (N=16384, r=8, p=1) run on the libuv threadpool stands in for "work off the main thread".

## Results (ms; EL = event-loop delay)
| Variant | Conc. | p50 | p95 | p99 | logins/s | EL p99 | CPU ms |
|---|---|---|---|---|---|---|---|
| bcryptjs cost 12 | 1 | 4231 | 4231 | 4231 | 0.3 | 138 | 983 |
| bcryptjs cost 12 | 5 | 5807 | 6214 | 6214 | 0.8 | 540 | 4911 |
| bcryptjs cost 12 | 20 | 27481 | 39180 | 39201 | 0.7 | 2252 | 19700 |
| bcryptjs cost 12 | 50 | 83371 | 97859 | 106300 | 0.6 | 5587 | 49346 |
| bcryptjs cost 10 | 1 | 403 | 403 | 403 | 2.6 | 121 | 249 |
| bcryptjs cost 10 | 5 | 1374 | 1898 | 1898 | 3.1 | 521 | 1226 |
| bcryptjs cost 10 | 20 | 6526 | 9088 | 9095 | 2.9 | 2072 | 4909 |
| bcryptjs cost 10 | 50 | 13642 | 18447 | 23614 | 3.5 | 5079 | 12217 |
| scrypt, threadpool | 1 | 66 | 66 | 66 | 15.3 | 13 | 122 |
| scrypt, threadpool | 5 | 74 | 131 | 131 | 50.2 | 19 | 588 |
| scrypt, threadpool | 20 | 417 | 448 | 454 | 46.9 | 18 | 2352 |
| scrypt, threadpool | 50 | 1657 | 2124 | 2143 | 26.4 | 13 | 5967 |

Machine load (1 min) per row ranged 52-67; the cost-12 single-request time (about 490 ms CPU per compare, 4 s wall) is distorted by load.

## Findings
- bcryptjs is pure JS and runs on the main thread: throughput is flat at about 0.3-0.8 logins/s (cost 12, measured) regardless of concurrency, and event-loop delay grows with queue depth (seconds at 20+). While hashing, the whole API process, including unrelated requests, stalls.
- Cost 10 is about 4x cheaper but has the same blocking shape; it also weakens the hash.
- Work on the libuv threadpool keeps the event loop responsive (EL p99 under 20 ms) at every level. Scaling with cores was not established (scrypt logins/s: 15, 50, 47, 26 at 1/5/20/50; more than 4 threads not tried).
- Caveat: scrypt (about 60 ms CPU per request) and bcrypt cost 12 (about 490 ms) are not the same work; the comparison only shows the effect of moving work off the main thread, not a like-for-like speed-up.
- The constant-time dummy-hash path (`DUMMY_PASSWORD_HASH`) doubles the cost for missing users; it must keep using the same primitive and cost as real hashes.

## Recommendation
1. Keep cost 12.
2. Move comparison off the main thread: native `bcrypt` (threadpool) or a `worker_threads` pool running bcryptjs. Hashes stay `$2a/$2b` compatible, so no migration is needed.
3. Keep the dummy-hash path on the same implementation and cost.
4. Re-measure with the chosen implementation on an idle machine (and k6 against a private environment) in a follow-up ticket before changing code.

## Follow-up: off-main-thread compare (YENI-16b)
Implementation: bcryptjs (cost 12, unchanged, no new dependency) runs inside a small fixed `worker_threads` pool (`packages/api/src/modules/auth/password-hash.ts`; size via `PASSWORD_HASH_POOL_SIZE`, default `min(4, max(1, cores-1))`). Login, register and password change call `hashPassword` / `comparePassword`; the dummy-hash path for missing users uses the same helper and cost. Hash format is `$2a/$2b`, no migration.

Measured with `packages/api/scripts/bench-login-hash.mjs --only bcryptjs-12,bcryptjs-12-pool` (2 reps per level), under the heavy-job lock on a shared dev machine, 10 cores, load average 25-30 during the run (so absolute times are inflated; compare rows within the same run). CPU is process-wide, including workers.

| Variant | Conc. | p50 ms | p95 ms | EL p99 ms | logins/s | CPU ms |
|---|---|---|---|---|---|---|
| BEFORE: bcryptjs main thread | 1 | 584 | 584 | 102 | 1.7 | 1118 |
| BEFORE: bcryptjs main thread | 5 | 2404 | 2405 | 505 | 2.1 | 4591 |
| BEFORE: bcryptjs main thread | 20 | 9369 | 9470 | 2021 | 2.1 | 18683 |
| AFTER: worker pool (4 threads) | 1 | 597 | 597 | 12.5 | 1.8 | 1182 |
| AFTER: worker pool (4 threads) | 5 | 529 | 1031 | 15.1 | 6.5 | 5017 |
| AFTER: worker pool (4 threads) | 20 | 2544 | 2600 | 13.2 | 7.7 | 19339 |

Reading: the event loop stays responsive (EL p99 about 13-15 ms versus 0.5-2 s), and throughput rises about 3-4x with 4 workers. Single-login latency is unchanged (same CPU work). Total CPU per login is unchanged; capacity is now bounded by pool size, not by one thread.
