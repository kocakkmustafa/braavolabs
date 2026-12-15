# Local authenticated read baseline (BRA-017)

Run only on a disposable API bound to 127.0.0.1 with isolated PostgreSQL, Redis and synthetic tenants. Keep offline mode enabled and provider credentials unset. The runner uses a numeric local port, sends only GET requests and refuses redirects. It never starts a run or requests a model. No changes to production rate limits are needed.

The [login hash benchmark](login-hash-cost.md) can count a rejected login as work. A 401 fails this read journey. Each iteration reads usage totals, the first ten inbox runs and the ten latest activity entries in order, with one second of think time after each response. A non-200 status or an unexpected JSON shape aborts the test. The thresholds require a complete iteration, traffic on every route, all checks passing, no failed requests and aggregate HTTP p95 at most 500 ms. This is a client-side sample, separate from the [monthly server SLO](../runbooks/slo-and-incident-response.md).

## Run

Use an isolated shell with no proxy, external output, HTTP debug logging or k6 scenario overrides. Prepare a temporary owner-only JSON file outside the checkout with an array of distinct access tokens from disposable local accounts, one per virtual user. For the small profiles, create the fixtures with the test API's ordinary registration route before starting k6. Keep the tokens valid through the entire run. Never include real sessions or save this file as an artifact. Remove it when tearing down the test environment.

| PROFILE | Virtual users | Run length | Sessions |
| --- | ---: | --- | ---: |
| smoke (default) | 1 | One iteration | 1 |
| baseline | 3 | 1 minute plus final iteration completion | 3 |
| capacity | 1,000 | 30 minutes plus final iteration completion | 1,000 |

From the repository root, with the temporary session file matching the selected profile, run

```sh
LOCAL_API_PORT=4000 LOCAL_SESSIONS_FILE=/absolute/path/to/local-sessions.json \
  PROFILE=baseline k6 run --no-usage-report packages/api/load/k6-read.js
```

The capacity profile also requires explicit `ALLOW_LOCAL_CAPACITY=1` on a dedicated isolated runner with pre-seeded sessions. Verify the available resources and fixture size first. Distinct token strings alone cannot establish separate user identities. Record the API revision, dataset, actual virtual users, completed iterations, per-route counts, p95 and failures for every result. A run with missing samples, an early exit or a failed threshold does not qualify.

## Local result on 2026-12-16

On platform f8341ff4 with the new script at 5a160829, k6 2.4.0 ran against the compiled API on a shared arm64 Mac with temporary PostgreSQL 16 and Redis. Three fresh users had separate empty workspaces. The negative control stopped on a rejected session (HTTP 401). Smoke completed three reads. The one-minute baseline with three virtual users completed 60 iterations, 60 requests per route, 180 successful checks, zero failed requests and an aggregate HTTP p95 of 38.48 ms. This covers local empty-workspace behavior only. Capacity, production data volume, release candidate performance and monthly SLO compliance remain unverified.
