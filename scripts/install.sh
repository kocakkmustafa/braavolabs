#!/usr/bin/env bash
set -euo pipefail

# ──────────────────────────────────────────────────────────
# Braavolabs — Self-Hosted Install Script
# ──────────────────────────────────────────────────────────
#
# Usage (pin BOTH the script and the checkout to one release tag; BRA-184):
#   curl -sSL https://raw.githubusercontent.com/<repo>/<tag>/scripts/install.sh \
#     | BRAAVOLABS_VERSION=<tag> bash
#   OR
#   BRAAVOLABS_VERSION=<tag> ./scripts/install.sh
#
# <tag> is a release tag such as v1.2.3 (a branch name such as "main" is
# refused: an unpinned install would run whatever was pushed last).
#
# Environment:
#   BRAAVOLABS_VERSION       release tag to install or update to (required for
#                            fresh installs AND for updating a git checkout;
#                            an existing non-git copy is used as it is). It is
#                            also written to .env as IMAGE_TAG so the api/ui
#                            images match the checkout.
#   BRAAVOLABS_INSTALL_DIR   target directory (default: $HOME/braavolabs)
#   BRAAVOLABS_REPO          git URL to clone (default: the public repo)
#
# Prerequisites:
#   - Docker + Docker Compose v2
#   - Git
# ──────────────────────────────────────────────────────────

# Everything this installer creates (the .env with generated secrets above all)
# is private to the current user from the first byte, never world-readable.
umask 077

INSTALL_DIR="${BRAAVOLABS_INSTALL_DIR:-$HOME/braavolabs}"
REPO_URL="${BRAAVOLABS_REPO:-https://github.com/kocakkmustafa/braavolabs.git}"
VERSION="${BRAAVOLABS_VERSION:-}"
PINNED=0   # 1 once the checkout is at the release tag (image tag follows it)

if [ -n "$VERSION" ] && ! [[ "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: BRAAVOLABS_VERSION must be a release tag like v1.2.3 (got: $VERSION)."
  exit 1
fi

echo "╔═══════════════════════════════════════════════╗"
echo "║        Braavolabs — Self-Hosted Setup         ║"
echo "╚═══════════════════════════════════════════════╝"
echo ""

# Check prerequisites
command -v docker >/dev/null 2>&1 || { echo "Error: Docker is required but not installed."; exit 1; }
command -v git >/dev/null 2>&1 || { echo "Error: Git is required but not installed."; exit 1; }

# Check Docker Compose
if docker compose version >/dev/null 2>&1; then
  COMPOSE_CMD="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE_CMD="docker-compose"
else
  echo "Error: Docker Compose is required but not installed."
  exit 1
fi

echo "1/5  Checking prerequisites..."
echo "     Docker: $(docker --version | head -1)"
echo "     Compose: $($COMPOSE_CMD version | head -1)"
echo ""

require_version() {
  if [ -z "$VERSION" ]; then
    echo "Error: set BRAAVOLABS_VERSION to the release tag to install (for example v1.2.3)."
    echo "       An unpinned install is refused on purpose."
    exit 1
  fi
}

# Clone or update, always at the pinned release tag
if [ -d "$INSTALL_DIR/.git" ]; then
  require_version
  echo "2/5  Updating existing installation to $VERSION..."
  cd "$INSTALL_DIR"
  # Real git failures (network, local changes, unknown tag) stop the install.
  git fetch --quiet origin "refs/tags/$VERSION:refs/tags/$VERSION"
  git checkout --quiet "refs/tags/$VERSION"
  PINNED=1
elif [ -d "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]; then
  # A directory somebody populated without git: use its files as they are.
  if [ ! -f "$INSTALL_DIR/compose.yaml" ] && [ ! -f "$INSTALL_DIR/ENV/compose.yaml" ]; then
    echo "Error: $INSTALL_DIR is not empty and holds no Braavolabs files."
    exit 1
  fi
  echo "2/5  Using existing non-git directory as is (version not enforced)"
  cd "$INSTALL_DIR"
else
  require_version
  echo "2/5  Installing $VERSION into $INSTALL_DIR..."
  # No `git clone --branch`: that also accepts a BRANCH named like the tag (BRA-184
  # review). Fetch the explicit refs/tags/ ref so only a real release tag installs.
  git init --quiet -- "$INSTALL_DIR"
  cd "$INSTALL_DIR"
  git remote add -- origin "$REPO_URL"
  git fetch --quiet --depth 1 origin "refs/tags/$VERSION:refs/tags/$VERSION"
  git checkout --quiet "refs/tags/$VERSION"
  PINNED=1
fi

# The application images follow the pinned release too: deploy.yml publishes
# ghcr.io/.../{api,ui}:<tag>, and ENV/compose.prod.yaml selects ${IMAGE_TAG:-latest}.
# Without this line a pinned checkout would still run whatever image was pushed last.
set_image_tag() {
  # grep exits 1 when nothing is left to copy (an empty .env: fine) but 2 when it
  # cannot READ the file. Then .env must stay exactly as it is: replacing it with a
  # file that holds only IMAGE_TAG would destroy the generated secrets.
  local rc=0
  grep -a -v '^IMAGE_TAG=' .env > .env.new || rc=$?
  if [ "$rc" -gt 1 ]; then
    rm -f .env.new
    echo "Error: could not read .env to set IMAGE_TAG; .env was left unchanged." >&2
    exit 1
  fi
  printf 'IMAGE_TAG=%s\n' "$VERSION" >> .env.new
  chmod 600 .env.new
  mv .env.new .env
}

# Generate .env if not exists
if [ ! -f ".env" ]; then
  echo "3/5  Generating environment configuration..."

  POSTGRES_PASSWORD=$(openssl rand -hex 16 2>/dev/null || head -c 32 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 32)
  REDIS_PASSWORD=$(openssl rand -hex 16 2>/dev/null || head -c 32 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 32)
  JWT_SECRET=$(openssl rand -hex 32 2>/dev/null || head -c 64 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 64)
  # ENCRYPTION_KEY protects every customer's BYOK LLM key at rest.
  # Without it, the API refuses to boot in production (env.ts/encryption.ts
  # both fail-fast on a missing / placeholder key). Generating one
  # per install is mandatory — without it the operator either copies
  # the .env.example placeholder (publicly known) or hits a boot loop.
  ENCRYPTION_KEY=$(openssl rand -hex 32 2>/dev/null || head -c 64 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 64)
  # LICENSE_JWT_SECRET signs the offline-license tokens that gate paid
  # pipeline exports. Independent secret so it can be rotated without
  # invalidating user sessions.
  LICENSE_JWT_SECRET=$(openssl rand -hex 32 2>/dev/null || head -c 64 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 64)

  # Create the file private BEFORE any secret is written into it.
  : > .env
  chmod 600 .env

  cat > .env <<ENVEOF
# Braavolabs — Self-Hosted Environment
# Generated on $(date -u +"%Y-%m-%dT%H:%M:%SZ")
#
# NOTE: NODE_ENV defaults to "development" inside this self-hosted preset
# so the local-friendly APP_URL (http://localhost:3000) doesn't trip the
# production guard in packages/api/src/config/env.ts. Switch to
# NODE_ENV=production AND set APP_URL to your real https:// domain
# before exposing this stack to the public internet.

NODE_ENV=development

# Database
POSTGRES_PASSWORD=$POSTGRES_PASSWORD
DATABASE_URL=postgresql://aicos:$POSTGRES_PASSWORD@postgres:5432/aicos_dev?schema=public

# Redis
REDIS_PASSWORD=$REDIS_PASSWORD
REDIS_URL=redis://:$REDIS_PASSWORD@redis:6379

# Auth (JWT signing key — required ≥32 chars, generated above)
JWT_SECRET=$JWT_SECRET

# At-rest encryption for BYOK LLM keys, integration credentials, IAP
# receipts. Required ≥32 chars; the API refuses to boot without it.
ENCRYPTION_KEY=$ENCRYPTION_KEY

# Pipeline export / offline license signing key (independent rotation)
LICENSE_JWT_SECRET=$LICENSE_JWT_SECRET

# API
API_PORT=8080
APP_URL=http://localhost:3000

# UI
UI_PORT=3000
NEXT_PUBLIC_API_URL=http://localhost:8080/api/v1

# Claude / Anthropic (required for AI agents)
ANTHROPIC_API_KEY=

# Stripe (optional — for billing)
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=

# Email (optional). EMAIL_PROVIDER: empty or sendgrid (uses SENDGRID_API_KEY),
# resend or postmark (both use EMAIL_API_KEY). SENDGRID_FROM_EMAIL is the sender
# for all of them: an address your mail service accepts from you.
EMAIL_PROVIDER=
EMAIL_API_KEY=
SENDGRID_API_KEY=
SENDGRID_FROM_EMAIL=

# OpenTelemetry (optional — for observability)
OTEL_EXPORTER_OTLP_ENDPOINT=
ENVEOF

  echo "     .env created with random credentials"
  echo ""
  echo "     IMPORTANT: Add your ANTHROPIC_API_KEY to .env for AI agents to work"
else
  echo "3/5  Using existing .env configuration"
  # An .env written by an older installer may be group/world readable.
  chmod 600 .env
fi
if [ "$PINNED" = 1 ]; then
  set_image_tag
fi

# Copy compose files if needed
if [ ! -f "compose.yaml" ]; then
  if [ -f "ENV/compose.yaml" ]; then
    cp ENV/compose.yaml compose.yaml
    cp ENV/compose.prod.yaml compose.prod.yaml
  fi
fi

echo "4/5  Starting services..."
$COMPOSE_CMD -f compose.yaml -f compose.prod.yaml up -d

echo ""
echo "5/5  Waiting for services to be healthy..."
sleep 5

# Check health
for i in {1..30}; do
  if curl -sf http://localhost:8080/health >/dev/null 2>&1; then
    echo ""
    echo "╔═══════════════════════════════════════════════╗"
    echo "║          Braavolabs is running!            ║"
    echo "╠═══════════════════════════════════════════════╣"
    echo "║  Dashboard:  http://localhost:3000            ║"
    echo "║  API:        http://localhost:8080/api/v1     ║"
    echo "║  Health:     http://localhost:8080/health     ║"
    echo "╠═══════════════════════════════════════════════╣"
    echo "║  Next steps:                                  ║"
    echo "║  1. Add ANTHROPIC_API_KEY to .env             ║"
    echo "║  2. Run the command below (a restart is not   ║"
    echo "║     enough: it keeps the old settings)        ║"
    echo "║  3. Open http://localhost:3000                ║"
    echo "╚═══════════════════════════════════════════════╝"
    echo ""
    echo "After every change of .env:"
    echo "  cd $INSTALL_DIR && $COMPOSE_CMD -f compose.yaml -f compose.prod.yaml up -d"
    exit 0
  fi
  sleep 2
done

echo ""
echo "Warning: API health check failed after 60s."
echo "Check logs with: $COMPOSE_CMD logs api"
echo "Services may still be starting up."
