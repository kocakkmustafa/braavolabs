<div align="center">

<img src="packages/ui/public/braavolabs-logo.png" alt="Braavolabs" width="120" />

# Braavolabs

**Build and supervise AI workflows.**

Set up an agent team, schedule a pipeline and follow its progress in the web dashboard. You can send instructions while a run is active and review requests that need your approval.

[Visit Braavolabs](https://braavolabs.com)

[![CI](https://github.com/kocakkmustafa/braavolabs/actions/workflows/ci.yml/badge.svg)](https://github.com/kocakkmustafa/braavolabs/actions/workflows/ci.yml)
[![Build & Deploy](https://github.com/kocakkmustafa/braavolabs/actions/workflows/deploy.yml/badge.svg)](https://github.com/kocakkmustafa/braavolabs/actions/workflows/deploy.yml)
[![Supply Chain Security](https://github.com/kocakkmustafa/braavolabs/actions/workflows/security.yml/badge.svg)](https://github.com/kocakkmustafa/braavolabs/actions/workflows/security.yml)
![Node](https://img.shields.io/badge/node-%3E%3D24.22.0-3c873a)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6)
![Next.js](https://img.shields.io/badge/Next.js-15-000)
![Postgres](https://img.shields.io/badge/Postgres-16-336791)
![i18n](https://img.shields.io/badge/i18n-14%20locales-00d1ff)

</div>

---

## Feature inventory

Use this table to find the code behind a feature and check what it needs. It describes this checkout. A hosted instance may run an earlier release or use different settings.

| Task | What you can do | What to check |
|---|---|---|
| Set up a team | Create a [company](packages/ui/app/companies/new/page.tsx) or browse [templates](packages/api/src/modules/templates/templates.router.ts). | Templates still need credentials for the services they use. |
| Choose a model | Use your own provider key or configure an endpoint such as Ollama. See [provider identities](packages/braavo-core/src/providers.ts). | The calling process needs network access to the model endpoint. Hosted tools still require their own connections. |
| Build a pipeline | Start from a description, edit steps, restore a revision or pause a schedule. See [pipeline routes](packages/api/src/modules/pipeline/router.ts). | Scheduled runs depend on Redis and a [worker](packages/api/src/modules/pipeline/runner.ts). |
| Follow a run | [Run routes](packages/api/src/modules/run/router.ts) support event streaming, pause, resume, stop and handoff. `POST /api/v1/runs/:id/steer` queues guidance. | Steering is asynchronous. A queued message does not confirm the agent acted on it. |
| Review a request | Use the [approvals inbox](packages/ui/app/approvals/page.tsx) to inspect pending requests. [Decisions](packages/api/src/modules/approval/router.ts) require permission. | Coverage depends on the operation and configuration. [Exact-action approval](packages/api/src/modules/approval/exact-action.ts) (`EXACT_ACTION_APPROVAL`) is off by default. The [step gate](packages/api/src/modules/pipeline/step-approval.ts) (`STEP_APPROVAL_GATE`) is off by default. |
| Monitor other systems | [Connect](packages/api/src/modules/external/router.ts) n8n, Make, Zapier or a generic endpoint. The [poller](packages/api/src/modules/external/poller.ts) reads enabled connections. | Zapier requires a JSON endpoint you provide. Controls depend on the adapter and remote permissions. |
| Export a pipeline | The [license API](packages/api/src/modules/license/license.router.ts) can encrypt a bundle for a registered machine. | Downloads require `LICENSE_JWT_SECRET`. External calls in the workflow still need their services. |
| Manage a subscription | The [receipt API](packages/api/src/modules/billing/iap/router.ts) verifies purchases. Silent restore for owned Apple subscriptions (`IAP_SILENT_RESTORE_ENABLED`) is off by default. | Under the [published offer](packages/ui/app/pricing/page.tsx), subscriptions are sold only in the iOS app through the App Store. Web and Android purchases are unavailable. Inference is not included. |

### Related clients

The [desktop app](https://github.com/kocakkmustafa/braavolabs-desktop), [command line](https://github.com/kocakkmustafa/braavolabs-cli) and [mobile app](https://github.com/kocakkmustafa/braavolabs-mobile) have separate builds. Check each client's documentation for its supported commands and setup. The [API entry point](packages/api/src/index.ts) mounts platform routes under `/api/v1`.

---

## Quick start (local dev)

Prerequisites: Node.js >= 24.22.0 (`package.json` `engines`), pnpm 9 (`packageManager` pins `pnpm@9.15.4`; use Corepack), Docker with Compose.

```bash
# 1. Clone
git clone https://github.com/kocakkmustafa/braavolabs.git
cd braavolabs

# 2. Dependencies, Prisma client and shared packages
pnpm install --frozen-lockfile
pnpm --filter @ai-company-os/db generate
for package in core memory integrations connector-sdk; do
  pnpm --filter "@ai-company-os/$package" build || exit 1
done

# 3. Env file (see "Environment variables" below for the names)
cp .env.example .env
#   Generate the required secrets and put them into .env:
#   ENCRYPTION_KEY=$(openssl rand -hex 32)
#   JWT_SECRET=$(openssl rand -hex 32)
#   Set POSTGRES_PASSWORD and a matching DATABASE_URL for the local
#   aicos user and aicos_dev database. Set APP_URL=http://localhost:3000.
#   Use a fresh local database. Check the target before migrating.

# 4. Local services (Postgres 16 + pgvector, Redis 7)
docker compose --env-file .env -f ENV/compose.yaml up -d

# 5. Migrate + start dev (turbo runs api and ui)
# Prisma runs in packages/db. Pass the root file's local URL to that command.
DATABASE_URL="$(env -u DATABASE_URL node --env-file=.env -p 'process.env.DATABASE_URL')" pnpm db:migrate
pnpm dev
```

The UI runs on `http://localhost:3000` (`next dev --port 3000`), the API on `http://localhost:8080` (`API_PORT` default; routes under `/api/v1`, health at `/api/v1/health`). Postgres and Redis are bound to `127.0.0.1:5432` / `127.0.0.1:6379`.

Run `pnpm test`, `pnpm lint` and `pnpm build` from the repository root. To stop the local services, run `docker compose --env-file .env -f ENV/compose.yaml down` from the same directory.

### Environment variables

Only names are listed here; values never go into the repository. The API validates them at boot in `packages/api/src/config/env.ts`.

| Name | Required | Note |
|---|---|---|
| `DATABASE_URL` | yes | Postgres connection string |
| `JWT_SECRET` | yes | minimum 32 characters. Production warns below 64. |
| `ENCRYPTION_KEY` | yes | at least 32 characters; encrypts credentials at rest |
| `POSTGRES_PASSWORD` | yes for Docker Compose | used by `ENV/compose.yaml` |
| `REDIS_URL` | no | defaults to `redis://localhost:6379` |
| `APP_URL` | no in dev | defaults to `http://localhost:3001`; must be an explicit `https://` URL in production |
| `ALLOWED_ORIGINS` | no | CORS allow-list |
| `API_PORT`, `API_HOST` | no | default `8080`, `0.0.0.0` |
| `LICENSE_JWT_SECRET` | no | signs offline pipeline-export licence tokens |
| `GROQ_API_KEY`, `GROQ_TRIAL_MODEL` | no | optional operator-funded model access, subject to configuration and limits |

Further optional names (OAuth, Stripe, Sentry, voice, outbound e-mail and others) are defined in `packages/api/src/config/env.ts` and `ENV/compose.prod.yaml`.

---

## Tech stack

| Layer | Choice |
|---|---|
| **Backend** | Node.js + TypeScript + Express + Prisma |
| **Frontend** | Next.js 15 (App Router) + Tailwind + Material Symbols |
| **Database** | Postgres 16 + pgvector (HNSW index) |
| **Cache / queue** | Redis 7 + BullMQ |
| **LLM** | [Provider adapters](packages/api/src/services/ai-client.ts) including Anthropic, OpenAI, Google, Ollama and LM Studio |
| **Auth** | JWT (HS256) + refresh tokens, Google + GitHub OAuth |
| **Billing** | [Mobile receipts](packages/api/src/modules/billing/iap/router.ts) and [Stripe integration code](packages/api/src/modules/billing/router.ts). The presence of Stripe code does not indicate an active checkout. |
| **Crypto** | AES-256-GCM (scrypt + HKDF key derivation), JWT HS256 |
| **i18n** | next-intl, 14 locales (`packages/ui/i18n/locales.ts`) |
| **Monorepo** | pnpm workspaces + Turbo |
| **Container** | Docker Compose (`ENV/compose.yaml` dev, `ENV/compose.prod.yaml` prod) |
| **CI / CD** | GitHub Actions (`ci.yml`, `deploy.yml`, `security.yml`, `ops-*.yml`) → AWS Lightsail host |

---

## Repo layout

```
braavolabs/
├── packages/
│   ├── api/                # Express API (auth, pipelines, runs, billing, license, ...)
│   ├── ui/                 # Next.js dashboard + marketing pages (messages/, i18n/)
│   ├── db/                 # Prisma schema + migrations
│   ├── core/               # Shared types + constants (plans, ...)
│   ├── braavo-core/        # Provider identities shared with the local daemon
│   ├── connector-sdk/      # Connector SDK
│   ├── memory/             # Episodic + semantic + graph memory engine (pgvector)
│   └── integrations/       # External service adapters
├── ENV/                    # Dockerfiles + compose files + nginx/Caddy config
├── docs/                   # Runbooks, design briefs, OpenAPI draft
├── e2e/                    # Playwright tests
├── .github/workflows/      # CI, Build & Deploy, security, ops workflows
└── scripts/                # install.sh, deploy and ops scripts (+ tests)
```

---

## Documentation

| Topic | File |
|---|---|
| Custom domain split (api / app subdomains) | [docs/custom-domain-setup.md](docs/custom-domain-setup.md) |
| Pipeline export DRM (machine-bound encryption) | [docs/pipeline-drm.md](docs/pipeline-drm.md) |
| Monthly operating cost worksheet for 1,000 active users | [docs/perf/operating-costs.md](docs/perf/operating-costs.md) |
| Deployment runbook (GitHub Actions → Lightsail) | [docs/deployment-github-actions.md](docs/deployment-github-actions.md) |
| REST API (OpenAPI 3.1 **draft**, list endpoints only; source of truth is the zod contract in `packages/api/src/__tests__/contract/rest-contract.ts`) | [docs/openapi-draft.yaml](docs/openapi-draft.yaml) |
| Runbooks (backup/restore, deploy/rollback, external connections HTTPS, SLO and incident response) | [docs/runbooks/](docs/runbooks/) |

Plus product context for Claude / coding agents in [`CLAUDE.md`](CLAUDE.md).

---

## Self-hosting

Read the [installer](scripts/install.sh) and [deployment guide](docs/deployment-github-actions.md) for the version you intend to run. Review the matching [Compose configuration](ENV/compose.prod.yaml) for required settings and optional services such as the worker, telemetry collector and backups.

For a fresh installation or a Git checkout, use the installer from a reviewed release tag and set `BRAAVOLABS_VERSION` to that same tag. The installer checks out the tag and sets `IMAGE_TAG` for the API and UI. An existing directory without Git metadata can reuse local files without enforcing the version. Use an empty destination for a reproducible first installation.

Before exposing an instance, configure HTTPS, production environment settings, model access and off-site backups. Verify that you can restore a backup.

---

## Status

Check [CI results](https://github.com/kocakkmustafa/braavolabs/actions/workflows/ci.yml) for the commit you intend to use. The [release history](https://github.com/kocakkmustafa/braavolabs/releases) and [deployment guide](docs/deployment-github-actions.md) cover tagged versions. A passing test run does not establish which features are enabled on a particular server.


---

## License

Source-available, all-rights-reserved during early access. For commercial / self-hosting licensing reach out at [founder@braavolabs.com](mailto:founder@braavolabs.com).

### Third-party dependency evidence

The CI `release-provenance` archive includes `licenses.json` and `NOTICE.txt` alongside the CycloneDX SBOM. Verify them against `SHA256SUMS`. To regenerate just the two files offline from a frozen pnpm installation, run from the workspace root with an empty output directory:

```sh
out=$(mktemp -d)
node scripts/production-notices.mjs "$out"
```

The inventory covers installed versions from `pnpm licenses list --prod` across the workspace. Optional packages vary by platform. Each row records the manifest's license string (`UNKNOWN` if absent or unsupported) and SHA-256 hashes for matching package-root texts such as LICENSE, LICENCE, COPYING and NOTICE. Review unknown declarations, empty file lists and any nested or bundled notices separately. This evidence does not establish the exact contents of a deployed image or resolve license obligations.
