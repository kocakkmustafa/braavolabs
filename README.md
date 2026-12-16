<div align="center">

<img src="packages/ui/public/braavolabs-logo.png" alt="Braavolabs" width="120" />

# Braavolabs

**Your AI agents & automations workspace.**

Build, run, and steer AI agent workflows in plain English — or connect the n8n / Make / Zapier automations you already run — and control them all from one workspace. BYOK, on-device optional. Every decision is logged, every spend is approved, every run is audited end-to-end. (The flagship onboarding template still spins up a fully-staffed **AI company** in ~10 minutes.)

🌍 **Production:** [braavolabs.com](https://braavolabs.com)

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

## What it does

Users sign up, describe their idea (or pick a starter — Content Studio, Outreach Strategist, Market Research, Brand Voice Builder), and Braavolabs composes a multi-agent AI team with a runnable pipeline. The platform is **BYOK** — users plug in their own Claude / OpenAI / Gemini / Groq / Ollama / 9 more provider keys, or take 3 free trial runs on a platform-provided Groq pool.

Every pipeline run produces:
- A reasoned, step-by-step audit trail (every tool call, every decision, every cost cent)
- Spend-approval gates for any action that touches money
- Risk stops (cost anomaly, loop detection, brand-violation, spam)
- Optional encrypted, machine-bound exports for offline / air-gapped use

---

## New in v2

The platform generalised from "an AI company" into an **agent & automation workspace** — the v1 capabilities stay; v2 adds:

- **Mid-run steering (HITL moat)** — inject guidance into a live agent on its next turn (`POST /api/v1/runs/:id/steer`), or have an agent **ask the operator a question** (`ask_user`) and resume on the answer. Resume is idempotent: already-completed steps are skipped, not re-run.
- **Connect & monitor external automations** — link an existing **n8n / Make / Zapier / generic-REST** instance; a poller mirrors its executions into one dashboard alongside native runs (`/connections` page; API `/api/v1/external-connections`).
- **Visual builder** — `/pipelines/[id]` has a List + interactive **React-Flow DAG canvas** and a **parallel-aware step editor** (group steps into concurrent stages).
- **Real-time** — run views stream over SSE (Redis pub/sub) instead of polling.
- **Full i18n** — UI localized across **14 locales** (tr, en, es-419, pt-BR, de, fr, ja, ar, it, ko, id, pl, hi, zh-Hans; Arabic is RTL).
- **CLI** — `braavo` (separate repo, [braavolabs-cli](https://github.com/kocakkmustafa/braavolabs-cli)): pipeline control (`runs`, `run`, `steer`, `handoffs`, `connections`) next to the multi-model council commands.
- **Mobile** — pocket control (run detail, steer) and an on-device (Gemma) mode; separate private repo.

---

## Quick start (local dev)

Prerequisites: Node.js >= 24.22.0 (`package.json` `engines`), pnpm 9 (`packageManager` pins `pnpm@9.15.4`; use Corepack), Docker with Compose.

```bash
# 1. Clone
git clone https://github.com/kocakkmustafa/braavolabs.git
cd braavolabs

# 2. Dependencies + Prisma client
pnpm install --frozen-lockfile
pnpm --filter @ai-company-os/db generate

# 3. Env file (see "Environment variables" below for the names)
cp .env.example .env
#   Generate the required secrets and put them into .env:
#   ENCRYPTION_KEY=$(openssl rand -hex 32)
#   JWT_SECRET=$(openssl rand -hex 32)
#   Set POSTGRES_PASSWORD and a matching DATABASE_URL.

# 4. Local services (Postgres 16 + pgvector, Redis 7)
docker compose --env-file .env -f ENV/compose.yaml up -d

# 5. Migrate + start dev (turbo runs api and ui)
pnpm db:migrate
pnpm dev
```

The UI runs on `http://localhost:3000` (`next dev --port 3000`), the API on `http://localhost:8080` (`API_PORT` default; routes under `/api/v1`, health at `/api/v1/health`). Postgres and Redis are bound to `127.0.0.1:5432` / `127.0.0.1:6379`.

Useful commands: `pnpm test` (turbo, vitest per package), `pnpm lint`, `pnpm build`, `pnpm db:seed`, `pnpm docker:down`.

### Environment variables

Only names are listed here; values never go into the repository. The API validates them at boot in `packages/api/src/config/env.ts`.

| Name | Required | Note |
|---|---|---|
| `DATABASE_URL` | yes | Postgres connection string |
| `JWT_SECRET` | yes | at least 32 characters (64 recommended in production) |
| `ENCRYPTION_KEY` | yes | at least 32 characters; encrypts credentials at rest |
| `POSTGRES_PASSWORD` | yes for Docker Compose | used by `ENV/compose.yaml` |
| `REDIS_URL` | no | defaults to `redis://localhost:6379` |
| `APP_URL` | no in dev | defaults to `http://localhost:3001`; must be an explicit `https://` URL in production |
| `ALLOWED_ORIGINS` | no | CORS allow-list |
| `API_PORT`, `API_HOST` | no | default `8080`, `0.0.0.0` |
| `LICENSE_JWT_SECRET` | no | signs offline pipeline-export licence tokens |
| `GROQ_API_KEY`, `GROQ_TRIAL_MODEL` | no | platform trial pool (empty = trial off) |

Further optional names (OAuth, Stripe, Sentry, voice, outbound e-mail and others) are defined in `packages/api/src/config/env.ts` and `ENV/compose.prod.yaml`.

---

## Tech stack

| Layer | Choice |
|---|---|
| **Backend** | Node.js + TypeScript + Express + Prisma |
| **Frontend** | Next.js 15 (App Router) + Tailwind + Material Symbols |
| **Database** | Postgres 16 + pgvector (HNSW index) |
| **Cache / queue** | Redis 7 + BullMQ |
| **LLM** | Anthropic / OpenAI / Google / Mistral / Groq / OpenRouter / DeepSeek / Kimi / Qwen / Cerebras / Zhipu GLM / Ollama / LM Studio / custom (14 providers, BYOK) |
| **Auth** | JWT (HS256) + refresh tokens, Google + GitHub OAuth |
| **Billing** | Stripe (webhook signature verified) |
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

Operators who want to run their own instance:

```bash
curl -sSL https://raw.githubusercontent.com/kocakkmustafa/braavolabs/<tag>/scripts/install.sh | BRAAVOLABS_VERSION=<tag> bash
```

Replace `<tag>` with a release tag (for example `v1.2.3`; see the repository's Releases). Pinning both the script and the checkout to the same tag keeps an install from running whatever was pushed last; the installer refuses branch names and an unset version (it fetches `refs/tags/<tag>` explicitly, so a branch that happens to share the tag's name is never installed). It also writes `IMAGE_TAG=<tag>` into `.env`, so the `api` and `ui` container images are the ones published for that same release, not `latest`. The generated `.env` (database, Redis and signing secrets) is created readable by your user only (`0600`).

The installer drops a working `docker compose` stack with the `postgres`, `redis`, `api` and `ui` services (`ENV/compose.prod.yaml`; it also defines `otel-collector` and `postgres-backup`). You bring your own:
- Cloudflare or Caddy for TLS
- Postgres backup off-site target (S3-compatible)
- LLM provider key (or set `GROQ_API_KEY` to enable trial-free user runs)

See [`docs/deployment-github-actions.md`](docs/deployment-github-actions.md) for the production reference deployment.

---

## Status

Production. CI status is shown by the badges above (the previous hard-coded test count was removed: it was not tied to a run). Security measures present in the code: AES-256-GCM at-rest credential encryption (`packages/api/src/lib/encryption.ts`), Stripe webhook signature verification (`packages/integrations/src/stripe/billing.ts`), rate limits that fail closed for auth routes when Redis is down (`packages/api/src/middleware/rateLimit.ts`), HSTS and `frame-ancestors 'none'` (`packages/ui/next.config.ts`, `packages/ui/middleware.ts`), and an SSRF guard for outbound URLs including cloud metadata endpoints (`packages/api/src/lib/ssrf.ts`).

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
