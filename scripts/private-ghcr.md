# BRA-248 · Claude release handoff

Development rehearsal only. Nothing imports the planner in production. No package,
pull, signature, image build, rollback or host evidence is implied. Run the synthetic
checks with `node --test --test-name-pattern GHCR scripts/deploy-platform.test.mjs`.

## Before requesting a release

- Confirm the proposed names under ghcr.io/kocakkmustafa. Keep braavolabs/api and
  braavolabs/ui for recovery. Pair braavolabs-private/api with braavolabs-private/ui.
  A name does not confer privacy. Require restricted grants, private visibility from
  first write and approved publisher and host identities. Stop if any are uncertain.
- A separately reviewed activation change must bind deploy.yml build tags and digest
  artifacts, compose.prod.yaml defaults and digest overrides, deploy-platform.sh
  local and remote checks, release journal, previous-good and both host cleanup
  scripts together. Keep historical migration attestations pinned. Never accept a
  free-form namespace. Resolve running image IDs to the exact recorded repository
  and digest, including worker = API. Reject ambiguity and mixed pairs.
- Use a clean pinned tree and independent, complete per-service blob manifests.
  buildPlan checks minimum inputs and externally supplied scan results. It cannot
  assess secret content or prove build completeness. Stage only verified bytes into
  empty contexts, including the reviewed recipe. Reject symlinks and rescan the
  final contexts. Review any additional required assets explicitly. Use disposable
  isolated builders per service, empty cache mounts, no shared cache imports or
  exports, no credentials in args, environment, logs or layers. Omit optional upload
  secrets and use only approved public configuration. Scan all layers, history,
  build outputs and caches before publishing. Keep redacted counts and verdicts
  bound to commit and digests. Stop on any missing proof.
- Resolve the existing Compose label discrepancy first. The rehearsal models an
  API-only third file using a synthetic identity. Verify actual service scope,
  ordered canonical files, ownership, permissions, immutable identity, project,
  network, working directory and release journal on host. Keep the BRA-045 override
  host-only and out of logs, artifacts and source. Never drop or wildcard a file
  check. Verify a signed skill and rejection of a tampered skill on both versions.

## Separately authorized cutover and recovery

Preserve reachable, cached previous-good images and sealed inputs. Require tested
database compatibility, backups and rollback rehearsal. Confirm anonymous denial
and authenticated host pulls by digest for both private packages. Verify digests,
container IDs, health, API, UI, worker mode, signatures and queue processing before
advancing previous-good. Freeze cleanup throughout.

On mismatch stop before switching. After switching, drain worker and restore the
recorded prior pair and worker mode by digest with the same protected signing
configuration if schema-compatible. Otherwise stop and escalate for approved data
recovery. Repeat identity, health and signature checks, journal the result and
retain both generations. Never retry via latest or disable signing.

Supply complete retained journals, previous-good, all host references and all
container IDs (including stopped) for any later cleanup review. The model only
lists potential IDs. Recheck protections under lock before any separately authorized
host cleanup. Public package retirement needs separate approval and dependency and
rollback review. HOLD-072 and BRA-048 remain independent open gates.
