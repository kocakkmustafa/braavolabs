import { config } from "dotenv";
import { resolve } from "path";
// Try loading .env from cwd first, then project root (../../)
const r1 = config({ path: resolve(process.cwd(), ".env") });
if (r1.error) {
  config({ path: resolve(process.cwd(), "../../.env") });
}

import { z } from "zod";
import { parseAcceptedEnvironments } from "../modules/billing/iap/apple-scope";

const envShape = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  API_PORT: z.coerce.number().default(8080),
  API_HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z.string().default("debug"),
  DATABASE_URL: z.string(),
  PAIRING_PASSWORD_SESSIONS: z.enum(["true", "false"]).optional(),
  PAIRED_APPROVAL_OUTBOX: z.enum(["true", "false"]).optional(),
  ARTIFACT_REVIEW: z.string().optional(), // KOD-07: only "true" opens it
  ARTIFACT_REVIEW_WORDS: z.enum(["true", "false", ""]).optional(), // KOD-07: words with a rejection (approval/artifact-review.md)
  // Once provisioned this separate pool is required on every API, including
  // during rollback, to retire sessions on logout. Never echo a supplied URL.
  PAIRING_DATABASE_URL: z.string().optional().refine(value => {
    if (!value) return true;
    try {
      const url = new URL(value);
      return ["postgresql:", "postgres:"].includes(url.protocol) && url.username === "aicos_pairing"
        && !!url.hostname && url.pathname.length > 1 && !url.hash
        && url.searchParams.getAll("schema").every(schema => schema === "public");
    } catch { return false; }
  }, "Invalid dedicated pairing connection"),
  // ── DB transaction wrapper budget (RLS-real) ──
  // The RLS binding wraps every model op in an interactive transaction. Prisma's
  // interactive-tx DEFAULTS (timeout 5s / maxWait 2s) are far tighter than the
  // pre-RLS world, where a plain query had no app-side wall-clock ceiling and
  // waited up to pool_timeout for a connection. Left at the defaults, a slow
  // analytics/report query would newly throw P2028 → 500 (a regression that
  // fires even before the STAGE 2 role switch). These generous defaults keep
  // STAGE 1 behavior-preserving; tune per-deployment via env.
  DB_TX_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  // Aligned with the compose pool_timeout (15s) so contention QUEUES for a
  // connection rather than fast-failing with P2028.
  DB_TX_MAXWAIT_MS: z.coerce.number().int().positive().default(15_000),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  // ── Run worker (BRA-117). Read and range-checked in lib/worker-config.ts;
  // an invalid value falls back to the default there rather than failing boot,
  // so these are declared here as free-form strings for documentation only.
  // RUN_WORKER_CONCURRENCY: 1-16 (default 1) · RUN_WORKER_DRAIN_TIMEOUT_MS:
  // 1000-120000 (default 8000, keep it under the container stop grace period).
  // RUN_WORKER_ENABLED ("false"/"0" = API-only process) is read straight from
  // process.env, like the other on/off flags that are not validated here.
  RUN_WORKER_CONCURRENCY: z.string().optional(),
  RUN_WORKER_DRAIN_TIMEOUT_MS: z.string().optional(),
  JWT_SECRET: z.string().min(32),
  JWT_EXPIRES_IN: z.string().default("1h"),
  JWT_REFRESH_EXPIRES_IN: z.string().default("7d"),
  // ── Web auth cookie mode (D-007 / E9) ──
  // When "true", the email/password login + register + refresh responses
  // ALSO deposit the access/refresh JWTs into httpOnly+Secure+SameSite=Strict
  // cookies, and authMiddleware accepts the access cookie when no
  // Authorization: Bearer header is present (bearer keeps priority). Default
  // "false" → byte-for-byte the pre-existing bearer-only behavior. Same
  // explicit string→bool transform as BYPASS_BILLING so ONLY the literal
  // "true" flips it on. Flipping this on in prod is a separate, user-gated
  // step that lands with the UI migration — see .env.example.
  AUTH_COOKIE_MODE: z.string().optional().default("false").transform((v) => v === "true"),
  LLM_PROVIDER: z.enum(["local", "api"]).default("api"),
  ANTHROPIC_API_KEY: z.string().optional(),
  // Default to Sonnet 5.5 (best price/perf for typical agent workloads). Override
  // via env for callers that need Opus or Haiku. Validate against the
  // PROVIDER_MODELS list in services/ai-client.ts before changing the default.
  CLAUDE_MODEL: z.string().default("claude-sonnet-5-5"),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_CREATOR_PRICE_ID: z.string().optional(),
  STRIPE_CREATOR_YEARLY_PRICE_ID: z.string().optional(),
  STRIPE_PRO_PRICE_ID: z.string().optional(),
  STRIPE_PRO_YEARLY_PRICE_ID: z.string().optional(),
  STRIPE_BUSINESS_PRICE_ID: z.string().optional(),
  STRIPE_BUSINESS_YEARLY_PRICE_ID: z.string().optional(),
  STRIPE_ENTERPRISE_PRICE_ID: z.string().optional(),
  STRIPE_ENTERPRISE_YEARLY_PRICE_ID: z.string().optional(),
  // Only "true" lets POST /billing/checkout sell a plan (modules/billing/router.ts). Default OFF; read from process.env per
  // request, declared here so a mistyped value stops the boot.
  WEB_CHECKOUT: z.enum(["true", "false", ""]).optional(),
  // Number of trusted reverse-proxy hops between the client and Express.
  //   0 → no proxy (dev)
  //   1 → nginx only (prod default)
  //   2 → Cloudflare + nginx (set on the same deploy as the DNS cutover)
  // See packages/api/src/index.ts for the full risk discussion.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
  APP_URL: z.string().default("http://localhost:3001"),
  // Public origin where THIS API is reachable from the internet. Used to
  // build links that must hit API routes directly (e.g. the one-click
  // GET /api/v1/auth/verify-email in verification emails — pointing those
  // at APP_URL 404s because the UI has no such page). Optional: when unset
  // it is resolved below — production → APP_URL (nginx serves /api/v1 on
  // the same origin), dev → http://localhost:<API_PORT>.
  API_PUBLIC_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  // Empty-string-tolerant URL validators. docker-compose's
  // `${VAR:-}` substitution sets an empty string when the value is
  // missing in .env, which `z.string().url()` rejects ("Invalid url").
  // Preprocessing maps "" → undefined so the optional() chain accepts it.
  GOOGLE_REDIRECT_URI: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),
  GITHUB_REDIRECT_URI: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),

  // ── Mobile OAuth (separate clients from the web flow) ──
  // Mobile uses its own OAuth client IDs because the redirect URI
  // schemes differ:
  //   - Web GitHub callback   = https://braavolabs.com/auth/callback
  //   - Mobile GitHub callback = braavolabs://oauth/github/callback
  // Apple Sign-In has no client_secret — verification is JWS-based
  // against appleid.apple.com JWKS, using the iOS bundle id as `aud`.
  GOOGLE_IOS_CLIENT_ID: z.string().optional(),
  GOOGLE_ANDROID_CLIENT_ID: z.string().optional(),
  GITHUB_MOBILE_CLIENT_ID: z.string().optional(),
  GITHUB_MOBILE_CLIENT_SECRET: z.string().optional(),
  // The iOS bundle identifier registered in App Store Connect. Used
  // as the `aud` claim for Apple Sign-In verification.
  APPLE_SIWA_BUNDLE_ID: z.string().optional(),
  // Sign in with Apple key (developer.apple.com → Keys, "Sign in with Apple"),
  // used only to revoke a deleted account's Apple tokens. Optional: without it
  // account deletion reports APPLE_PENDING and asks the user to remove access.
  // PEM accepted single-line with literal `\n`, like APPLE_PRIVATE_KEY.
  // Append-only erasure ledger (JSONL, sha256 ids only) on storage that is NOT
  // part of the database backup; replayed after a restore. Optional.
  ERASURE_LEDGER_PATH: z.string().optional(),
  APPLE_SIWA_TEAM_ID: z.string().optional(),
  APPLE_SIWA_KEY_ID: z.string().optional(),
  APPLE_SIWA_PRIVATE_KEY: z.string().optional().transform((v) => (v ? v.replace(/\\n/g, "\n") : v)),

  // Apple Sign-In Web (Service ID) — separate from the iOS bundle
  // because Apple treats web SIWA as a distinct OAuth client. Create
  // a Services ID at developer.apple.com (e.g. `com.braavolabs.signin`)
  // and link it to the primary App ID so the user's Apple `sub` is
  // shared across web + mobile sign-ins.
  APPLE_WEB_SERVICE_ID: z.string().optional(),
  // Full callback URL that Apple POSTs back to (form_post). Must
  // match the "Return URLs" list configured on the Service ID exactly.
  // e.g. https://api.braavolabs.com/api/v1/auth/apple/callback
  APPLE_WEB_REDIRECT_URI: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().url().optional(),
  ),

  // Mail service behind sendEmail, checked in integrations/email-providers.ts: sendgrid (default,
  // key SENDGRID_API_KEY), resend or postmark (key EMAIL_API_KEY). An unknown name sends nothing.
  EMAIL_PROVIDER: z.string().optional(),
  EMAIL_API_KEY: z.string().optional(),
  SENDGRID_API_KEY: z.string().optional(),
  SENDGRID_FROM_EMAIL: z.string().optional(),
  // Account mail only (docs/account-mail.md): empty = the service above, google = Google Workspace.
  // Read in integrations/google-mail.ts. The key is the base64 of the service account's key file.
  ACCOUNT_MAIL_PROVIDER: z.string().optional(),
  ACCOUNT_MAIL_GOOGLE_KEY: z.string().optional(),
  ACCOUNT_MAIL_GOOGLE_USER: z.string().optional(),
  ACCOUNT_MAIL_GOOGLE_FROM: z.string().optional(),
  ACCOUNT_MAIL_DAILY_CAP: z.string().optional(),
  // BYPASS_BILLING: z.coerce.boolean() coerces ANY non-empty string to true
  // (Boolean("false") === true in JavaScript). Use an explicit string→bool
  // transform so only the literal "true" enables bypass — every other value
  // (including "false", "0", empty, missing) keeps billing enforcement on.
  BYPASS_BILLING: z.string().optional().default("false").transform((v) => v === "true"),
  // TENANT_CONTEXT_FAIL_CLOSED (BR-P0-004): when on, a Prisma model op from a
  // path that declared NEITHER runWithTenant nor runWithoutTenant throws
  // instead of querying with app.tenant_id NULL (which disables RLS for that
  // query). Defaults ON. Same explicit string transform as BYPASS_BILLING —
  // z.coerce.boolean() would make "false" true. Set the literal "false" to
  // restore the old fail-open behavior without a rollback.
  TENANT_CONTEXT_FAIL_CLOSED: z
    .string()
    .optional()
    .default("true")
    .transform((v) => v !== "false"),
  // RLS_BIND_SYSTEM_SCOPE (BRA-112, RLS Phase 2): when "true", every query on an
  // explicitly system-scoped path (runWithoutTenant) also sets
  // `app.system_scope = 'on'` on its connection, so the policies keep admitting
  // workers, cron and webhooks after the database-side fail-closed switch
  // (`ALTER DATABASE … SET app.rls_fail_closed = 'on'`) is flipped. Default
  // "false": no behaviour change until Orchestration approves the rollout.
  // Only the literal "true" enables it (same pattern as BYPASS_BILLING); "TRUE" or "1" stay off.
  // Scope: only calls that go through the Prisma extension hook and `tenantTx`. Raw
  // `prisma.$queryRaw` / `$executeRaw` and a bare `prisma.$transaction` do not pass the hook
  // and get no system scope; they must be moved into `tenantTx` before the database-side flip
  // (scripts/check-raw-queries.mjs). Policy side and order: packages/db/docs/rls-phase2.md.
  RLS_BIND_SYSTEM_SCOPE: z.string().optional().default("false").transform((v) => v === "true"),
  // GOZ-10: a customer's own evaluations (/bench/evaluations) on their own key.
  // Active only together with PROVIDER_SPEND_CAP; read from process.env per request.
  BENCH_TENANT_EVAL: z.string().optional(),
  // MAL-05: at a spend limit of the customer a step goes on with a model on their own machine, if their chain has one.
  // Active only together with PROVIDER_SPEND_CAP; read from process.env per call.
  SPEND_CAP_LOCAL_FALLBACK: z.string().optional(),
  // KOD-10: a second model reads the finished result of a step (modules/pipeline/second-read.md). Default OFF; read from process.env per
  // call, declared here so a mistyped value stops the boot.
  SECOND_MODEL_READ: z.enum(["true", "false", ""]).optional(),
  // EK4-06: measures CPU, stored media and notifications per tenant and day, and opens GET /quotas. Limits nothing.
  HOSTED_USAGE_METER: z.string().optional(),
  ENCRYPTION_KEY: z.string().min(32),
  // Sentry — leave unset in dev, set in prod. The SDK no-ops when missing.
  // Empty string tolerated (docker-compose default substitution).
  SENTRY_DSN: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  SENTRY_RELEASE: z.string().optional(),
  // Without effect since crash reports hold no traces; still accepted, so that an older .env starts.
  SENTRY_TRACES_SAMPLE_RATE: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.coerce.number().min(0).max(1).optional(),
  ),
  // Off-site backup destination (S3-compatible URL) for postgres-backup
  // service. Empty = no off-site sync (acceptable for dev/staging).
  BACKUP_S3_BUCKET: z.string().optional(),
  BACKUP_S3_PREFIX: z.string().optional(),
  BACKUP_S3_REGION: z.string().optional(),
  // Trial LLM (Groq) — when set, new tenants on FREE plan get N pipeline
  // runs routed through the holding-owned key before they must BYOK.
  // Empty = trial system off (older tenants or self-hosted deployments
  // where the operator doesn't want to pay for LLM trials).
  GROQ_API_KEY: z.string().optional(),
  GROQ_TRIAL_MODEL: z.string().default("openai/gpt-oss-120b"),
  CEREBRAS_API_KEY: z.string().optional(),
  ZHIPU_API_KEY: z.string().optional(),
  // ── Forge onboarding trial-credit cap (FAZ1-1C) ──
  // Separate from GROQ_TRIAL_MODEL / trialRunsLimit above (that gate is a
  // per-tenant RUN COUNT for the main pipeline runner's Groq fallback). This
  // one is a USD SPEND ceiling, tenant-wide + lifetime (not periodic), that
  // bounds how much of Braavolabs' own held free-tier keys (Cerebras / Groq /
  // Zhipu — see modules/billing/trial-credit.service.ts) the Forge onboarding
  // wizard's "try before you BYOK" flow may spend on a tenant's behalf.
  // Default 0 = the trial-credit gate is CLOSED — every trial-funded call is
  // refused fail-closed until an operator explicitly sets a positive cap.
  // Plain USD (e.g. "0.50"), NOT micro-usd — trial-credit.service.ts is the
  // only place that converts to the micro-usd integer units usage_meters
  // stores its `value` column as.
  FORGE_TRIAL_CREDIT_USD_CAP: z.coerce.number().nonnegative().default(0),
  // Pipeline export DRM. LICENSE_JWT_SECRET signs offline license tokens;
  // empty here means the /license/* endpoints return 503. TTL controls how
  // many days the token is valid before requiring an online re-verify.
  LICENSE_JWT_SECRET: z.string().optional(),
  LICENSE_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  LICENSE_MACHINE_CHANGES_PER_MONTH: z.coerce.number().int().min(0).max(100).default(1),
  // ── Mobile In-App Purchase verification ──
  // Apple App Store Server API (StoreKit 2 path):
  APPLE_ISSUER_ID: z.string().optional(),
  APPLE_KEY_ID: z.string().optional(),
  // PEM-formatted ES256 private key downloaded from App Store Connect.
  // Docker `.env` files cannot store actual newlines, so we accept the PEM
  // as a single-line value with `\n` (literal backslash-n) as the line
  // separator and unescape here. If the value is already multi-line
  // (e.g. via a secrets-mount that preserves newlines), the replace is a
  // no-op.
  APPLE_PRIVATE_KEY: z.string().optional().transform((v) => (v ? v.replace(/\\n/g, "\n") : v)),
  // Trimmed: a stray space or newline from a secret manager must not turn every genuine Apple notification into a
  // bundle mismatch (BRA-300). Whitespace only = unset.
  APPLE_BUNDLE_ID: z.string().optional().transform((v) => v?.trim()),
  // BRA-300: which Apple environments the notification endpoint accepts (comma separated: Production, Sandbox,
  // Xcode, LocalTesting). Unset = all four (a Sandbox event keeps being accepted and only marked). Checked
  // together with APPLE_BUNDLE_ID against the signed payload; a typo fails at boot, not at the first event.
  APPLE_ASN_ACCEPTED_ENVIRONMENTS: z
    .string()
    .optional()
    .refine(
      (v) => {
        try {
          parseAcceptedEnvironments(v);
          return true;
        } catch {
          return false;
        }
      },
      { message: "APPLE_ASN_ACCEPTED_ENVIRONMENTS must be a comma separated list of: Production, Sandbox, Xcode, LocalTesting" },
    ),
  // BRA-303: source address check of the Apple notification endpoint. off (default) = no check; log = a request
  // from outside Apple's 17.0.0.0/8 is logged and counted and still processed; enforce = refused with 403 before
  // any signature work. The address is req.ip only (Express trust proxy = TRUST_PROXY_HOPS), never a header.
  APPLE_NOTIFY_SOURCE_IP_MODE: z.enum(["off", "log", "enforce"]).default("off"),
  // BRA-303: oldest accepted signedDate of a verified notification, in hours (also 5 minutes of clock skew into the
  // future). Apple retries a failed delivery for roughly 72 hours, so the window must stay wider than that.
  APPLE_NOTIFY_MAX_AGE_HOURS: z.coerce.number().positive().max(24 * 365).default(168),
  // BRA-303: the app's numeric Apple id (digits only). When set, a Production notification must carry the same
  // data.appAppleId. Unset = no check. Sandbox notifications are never checked (Apple does not send the id there).
  APPLE_APP_APPLE_ID: z
    .string()
    .optional()
    .transform((v) => (v?.trim() ? v.trim() : undefined))
    .refine((v) => v === undefined || /^[0-9]+$/.test(v), { message: "APPLE_APP_APPLE_ID must be a digit string" }),
  // Legacy verifyReceipt fallback (pre-StoreKit 2 builds):
  APPLE_SHARED_SECRET: z.string().optional(),
  // Google Play Developer API:
  GOOGLE_PLAY_PACKAGE_NAME: z.string().optional(),
  // Base64-encoded service account JSON. Decode + parse on first use.
  GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: z.string().optional(),
  // Google Play RTDN Pub/Sub push authentication (FINDINGS C1). The push
  // subscription must be configured with an OIDC service-account token;
  // the /billing/iap/google/notify endpoint verifies it. Audience is the
  // value set on the push subscription (typically the notify URL). The
  // service-account email is a complementary binding: RTDN admission requires
  // both the exact audience and the exact verified workload identity.
  GOOGLE_PUBSUB_AUDIENCE: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().min(1).optional(),
  ),
  GOOGLE_PUBSUB_SA_EMAIL: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().email().optional(),
  ),
  // Support closes the account of a person under 18 (lib/account-closure.ts). Default OFF; read from process.env
  // on each call, declared here so a mistyped value stops the boot.
  ACCOUNT_CLOSURE: z.enum(["true", "false", ""]).optional(),
  // GUV-02: end every session of a person at once (lib/session-version.ts). Default OFF; read on each call.
  SIGN_OUT_EVERYWHERE: z.enum(["true", "false", ""]).optional(),
  // GUV-01: the second step of a sign-in (lib/second-step.ts). Default OFF; read on each call.
  SECOND_STEP_SIGN_IN: z.enum(["true", "false", ""]).optional(),
  // EK4-04 Team seats (modules/team-seats). All are read from process.env on each call and declared here so a
  // mistyped value stops the boot. The seat price has no default: unset shows no price.
  TEAM_SEATS: z.enum(["true", "false", ""]).optional(),
  TEAM_SEAT_MONTHLY_USD: z.string().trim().regex(/^(\d+(\.\d{1,2})?)?$/, "TEAM_SEAT_MONTHLY_USD must be an amount like 12 or 12.50").optional(),
  // Needed as soon as TEAM_SEATS is on: checked below the schema.
  TEAM_SINGLE_SEAT_SINCE: z.union([z.literal(""), z.iso.date()]).optional(),
  // Workspaces (ids, comma separated) where a free test purchase of a store gives Team: the App Review account.
  TEAM_SEATS_REVIEW_TENANTS: z.string().trim().regex(/^([\w-]+(\s*,\s*[\w-]+)*)?$/, "TEAM_SEATS_REVIEW_TENANTS must be workspace ids separated by commas").optional(),
  // BRA-UX-API-03k: plan-wide agent quota. Default-off; plan numbers come from the founder (modules/company/agent-capacity.ts).
  AGENT_QUOTA_ENABLED: z.string().optional().default("false").transform((v) => v === "true"),
  // ENT-06 b: write runs.budget_usd at run admission from the audited project/agent monthly limits
  // (modules/spend-cap/run-budget.md). Default OFF; read from process.env per run, declared here so a mistyped value stops the boot.
  RUN_BUDGET_SOURCE: z.enum(["true", "false", ""]).optional(),
  // GUV-03: one owner per run (modules/run/run-owner.md). Any other spelling stops the start instead of being off in silence.
  RUN_SINGLE_OWNER: z.enum(["true", "false", ""]).optional(),
  // MAL-08: check who may put which model on an agent, and GET /companies/:id/models/options
  // (modules/company/model-authority.md). Default OFF; read from process.env per request.
  AGENT_MODEL_AUTHORITY: z.enum(["true", "false", ""]).optional(),
  // AJS-03: push committed budget alerts to company admins (modules/spend-cap/scope-limits.md). Default OFF;
  // read from process.env at start, declared here so a mistyped value stops the boot.
  BUDGET_ALERT_DELIVERY: z.enum(["true", "false", ""]).optional(),
  // ENT-03: delete skill install approvals 30 days after their expiry (docs/ent-03-skill-install-authority.md). Default OFF;
  // read from process.env at start, declared here so a mistyped value stops the boot.
  SKILL_INSTALL_APPROVAL_CLEANUP: z.enum(["true", "false", ""]).optional(),
  // BIL-02: an agent may ask for one action on its owner's computer (modules/run/executor-contract.md). Default OFF; also needs the
  // execution grants with all their switches. Read from process.env per step, declared here so a mistyped value stops the boot.
  COMPUTER_ACTIONS: z.enum(["true", "false", ""]).optional(),
  // BIL-02: the agent of such a step may also be shown the app, when its owner ticked it (docs/computer-look.md). Default OFF; also needs
  // COMPUTER_ACTIONS. Read from process.env per request, declared here so a mistyped value stops the boot.
  COMPUTER_LOOK: z.enum(["true", "false", ""]).optional(),
  // KOD-02: start a run for one named computer of its owner (modules/run/computer-target.md). Default OFF; also needs the executor
  // contract, WORK_SESSIONS and EXECUTION_GRANTS. Read from process.env per request, declared here so a mistyped value stops the boot.
  COMPUTER_TARGET: z.enum(["true", "false", ""]).optional(),
  // MAL-11: which company may use which models, as JSON (services/team-model-policy.md). Unset = no policy. Any other value that does not
  // parse, also an empty one, refuses every model call; the boot goes on so that the rest of the API stays up. Read from process.env per call.
  TEAM_MODEL_POLICIES: z.string().optional(),
  // Under PROVIDER_SPEND_CAP a connector without a spend cap of its own runs only when an administrator marked it as free
  // (modules/marketplace/free-mark.ts). Default OFF; read from process.env per call, declared here so a mistyped value stops the boot.
  FREE_CONNECTOR_MARK: z.enum(["true", "false", ""]).optional(),
  // ENT-06 d: connector costs are written to tenant_connector_spend only (modules/marketplace/connector-spend.md). Default OFF; turn
  // it on only when every process runs a release that reads that table.
  CONNECTOR_SPEND_TABLE: z.enum(["true", "false", ""]).optional(),
  // Every call of a connector tool asks a person, at every autonomy level (modules/marketplace/connector-tool-risk.ts). Default OFF; belongs
  // together with EXACT_ACTION_APPROVAL. Read from process.env per call, declared here so a mistyped value stops the boot.
  CONNECTOR_CALLS_ALWAYS_ASK: z.enum(["true", "false", ""]).optional(),
  // MOB-07: relay commands v2 (modules/relay/relay-commands-v2.md). Default OFF; read from process.env per request,
  // declared here so a mistyped value stops the boot.
  RELAY_COMMAND_RECEIPTS: z.enum(["true", "false", ""]).optional(),
  // BRA-P1-03-N1: /tenant-repos allowlist routes. Default-off (404). Needs the v* migration first.
  TENANT_REPOS_ENABLED: z.string().optional().default("false").transform((v) => v === "true"),
  // BRA-P2-02e: POST /agents/:id/worktree/plan (dry-run preview, no persistence). Default-off: 404 while false.
  WORKTREE_PLAN_ENABLED: z.string().optional().default("false").transform((v) => v === "true"),
  // Durable webhook admission/DLQ rollout switch. Default-off keeps the
  // migration and code deploy reversible until the operator explicitly
  // enables delivery-ledger processing after schema verification.
  // Default-off: enable only after the additive lineage migration and client
  // regeneration have been independently verified. Disable for rollback;
  // persisted evidence is retained and the old conservative fence returns.
  GOOGLE_PURCHASE_LINEAGE_ENABLED: z.string().optional().default("false").transform((v) => v === "true"),
  IAP_DELIVERY_RELIABILITY_ENABLED: z.string().optional().default("false").transform((v) => v === "true"),
  // A permanently failing provider lookup or persistence target must not
  // create an infinite store-redelivery loop. The final validated attempt is
  // durably poisoned with a bounded code and terminally acknowledged.
  IAP_DELIVERY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  // A store purchase is compared with the account whose token it carries (modules/billing/iap/purchase-account.ts). Default OFF;
  // read from process.env per request, declared here so a mistyped value stops the boot.
  IAP_ACCOUNT_TOKEN_CHECK: z.enum(["true", "false", ""]).optional(),
  // No access while a store or Stripe tries a failed renewal again (modules/billing/payment-grace.ts). Default OFF; read from
  // process.env per request, declared here so a mistyped value stops the boot. Same value on api and worker.
  NO_PAYMENT_GRACE: z.enum(["true", "false", ""]).optional(),
  // BRA-297a: periodic Apple re-verification sweeper (modules/billing/iap/reverify-sweeper.ts).
  // OFF by default: with ENABLED unset/false the API behaves exactly as before (no timer, no query,
  // no Apple call). While ENABLED=true the sweeper stays in DRY-RUN (counts only, buckets in the log,
  // no Apple call, no write) until DRY_RUN is set to the literal "false": both switches are separate
  // operator decisions. BATCH = most rows re-verified per tick; INTERVAL_MIN = minutes between ticks.
  IAP_SILENT_RESTORE_ENABLED: z.string().optional().default("false").transform((v) => v === "true"),
  IAP_REVERIFY_ENABLED: z.string().optional().default("false").transform((v) => v === "true"),
  IAP_REVERIFY_DRY_RUN: z.string().optional().default("true").transform((v) => v !== "false"),
  // With DRY_RUN=true: SHADOW=true asks Apple and logs bucketed would-close/would-update counts (no write); false = counts only.
  IAP_REVERIFY_SHADOW: z.string().optional().default("false").transform((v) => v === "true"),
  IAP_REVERIFY_BATCH: z.coerce.number().int().min(1).max(200).default(50),
  IAP_REVERIFY_INTERVAL_MIN: z.coerce.number().int().min(5).max(1440).default(60),
  // RevenueCat (optional unified path covering both stores):
  REVENUECAT_WEBHOOK_SECRET: z.string().optional(),
  // ── Outbound-contact gates (legal finding B-06) ──
  // Email to CRM contacts, outreach sequences and the voice agent are OFF
  // unless the literal "true" is set. Unset (the production default) = off.
  // lib/outbound-gates.ts reads process.env at call time; these entries only
  // document and shape-check the names.
  OUTBOUND_EMAIL_ENABLED: z.string().optional(),
  OUTREACH_SEQUENCES_ENABLED: z.string().optional(),
  VOICE_AGENT_ENABLED: z.string().optional(),
  // ── Webhook intake (ENT-07, OTO-09), all OFF unless the literal "true" is set ──
  // The webhook module reads process.env at call time; these entries document and shape-check the names.
  WEBHOOK_CREDENTIAL_STORE: z.string().optional(),
  WEBHOOK_SENDER_GRANTS: z.string().optional(),
  EMAIL_TRIGGER: z.string().optional(),
  // Legal config for outbound contact (see getOutboundLegalConfig in
  // lib/outbound-gates.ts, read at call time). Empty/unset = missing; with a
  // flag on and a value missing the send / call is refused (LEGAL_CONFIG_MISSING).
  // Wording and values are founder-approved; nothing is hard-coded.
  OUTBOUND_LEGAL_SENDER_ADDRESS: z.string().optional(),
  OUTBOUND_LEGAL_UNSUBSCRIBE_TEXT: z.string().optional(),
  VOICE_AI_DISCLOSURE_TEXT: z.string().optional(),
  VOICE_CALL_WINDOW: z.string().optional(),
  // BRA-P1-03c: deploy / merge agent tools. OFF unless "true" (founder approval required).
  DEPLOY_MERGE_TOOLS_ENABLED: z.string().optional(),
  // BRA-093: external-automation adapters (n8n / Make / generic) accept https:// only. LOCAL DEVELOPMENT escape
  // hatch: the literal "true" also allows http:// to a LOOPBACK host (localhost, 127.0.0.1, [::1]). Never set in
  // production; unset = off. modules/external/adapters/types.ts reads process.env at call time; this entry only
  // documents and shape-checks the name.
  EXTERNAL_ALLOW_INSECURE_HTTP: z.string().optional(),
  // ENT-10: pinned run authority for Make pause and resume; only the literal "true" is ON (external/adapters/types.ts).
  MAKE_RUN_AUTHORITY: z.string().optional(),
  EXTERNAL_RETRY_STOP: z.string().optional(), // OTO-03, same rule
  EXTERNAL_PERSON_CONTROL: z.string().optional(), // OTO-03, same rule (external/person-control.ts)
  OUTSIDE_APPROVAL_ASKS: z.string().optional(), // OTO-02, same rule (external/outside-ask.ts)
  APPROVAL_SESSION_STAMP: z.string().optional(), // ONY-13: only "true" is ON (approval/decision-session.ts)
  FULL_DATA_EXPORT: z.string().optional(), // EKP-10: only "true" is ON (export/company-data.ts, user/personal-export.ts)
  MEMORY_CAPTURE_ASK: z.string().optional(), // SOH-06: only "true" is ON (memory/options.ts)
  MEMORY_IN_PROMPT: z.string().optional(), // SOH-06: only "true" is ON (memory/prompt-memory.ts)
  MEMORY_ROLE_LIMIT: z.string().optional(), // SOH-08: only "true" is ON (memory/role-limit.ts)
  TEAM_SKILLS: z.enum(["true", "false", ""]).optional(), // EKP-12: only "true" is ON (team-skills/router.ts)
  APPROVALS_WAIT: z.string().optional(), // OTO-02, same rule (approval/wait-switch.ts)
  EXTERNAL_TARGET_LIST: z.string().optional(), // OTO-03, same rule (external/agent-targets.ts)
  MODEL_TEXT_MASKING: z.string().optional(), // EK1-06: only "true" is ON (lib/personal-data.ts)
  // Vapi voice webhook HMAC secret — used to verify inbound Vapi callbacks.
  VAPI_WEBHOOK_SECRET: z.string().optional(),
  // ── Air-gap / offline mode ──
  // When true, the LLM router refuses every non-local provider, the
  // export DRM enforces machine binding (already on), and outbound
  // SaaS integrations (HubSpot, SendGrid, Stripe webhooks, etc.) skip
  // network calls. Designed for self-hosted air-gapped deployments —
  // operator pairs this with Ollama or LM Studio as the LLM provider.
  OFFLINE_MODE: z.string().optional().default("false").transform((v) => v === "true"),
  // BRA-504 / ONY-09: outbound requests leave only to a rule in lib/egress-rules.ts.
  // Default OFF. lib/egress-rules.ts reads process.env per call; declared here so
  // that a mistyped value that reaches the process ("1", "TRUE") stops the boot instead of leaving it OFF.
  EGRESS_RULES_ENFORCE: z.enum(["true", "false", ""]).optional(),
  // ONY-09: owners approve their tenant's own destinations (/egress-rules, 404 while OFF). Changes no outbound request.
  EGRESS_RULES_APPROVAL: z.enum(["true", "false", ""]).optional(),
  // ── Native tool-use kill-switch (E2/T3) ──
  // Comma-separated allowlist of providers permitted to use NATIVE
  // function-calling (OpenAI `tools`, Gemini `functionDeclarations`).
  // Unset = all non-Anthropic providers enabled (see
  // DEFAULT_NATIVE_TOOLUSE_PROVIDERS in services/ai-client.ts). Removing a
  // provider instantly restores the legacy prompt-embedding behavior for it
  // — the rollback lever for the tool-use translation layer. ANTHROPIC is
  // never gated (SDK-native path predates this layer).
  NATIVE_TOOLUSE_PROVIDERS: z.string().optional(),
  // ── Scheduled-pipeline timezone pin (E4) ──
  // BullMQ JobScheduler evaluates cron patterns against this IANA timezone.
  // The prod container ships no TZ env and node:20-alpine carries no tzdata,
  // so the *old* in-process node-cron effectively fired against UTC. We pin
  // the default to "UTC" to reproduce that firing behavior byte-for-byte on
  // cutover (deterministic, no silent wall-clock shift). Operators who want
  // schedules interpreted in local time set e.g. SCHEDULER_TZ="Europe/Istanbul"
  // — but that is an intentional behavior change, never an accidental drift.
  SCHEDULER_TZ: z.string().default("UTC"),
});

export type Env = z.infer<typeof envShape>;

const parsed = envShape.parse(process.env);

// Safety: BYPASS_BILLING must never be true in production
if (parsed.NODE_ENV === "production" && parsed.BYPASS_BILLING) {
  throw new Error("BYPASS_BILLING cannot be true in production");
}

// Safety: APP_URL must be an explicit https:// URL in production. The Zod
// default ("http://localhost:3001") is dev-only — leaking it into prod would
// leak OAuth tokens / redirects to localhost from the user's browser.
if (parsed.NODE_ENV === "production") {
  const isDefault = parsed.APP_URL === "http://localhost:3001";
  const isHttps = parsed.APP_URL.startsWith("https://");
  if (isDefault || !isHttps) {
    throw new Error(
      `APP_URL must be set to an explicit https:// URL in production. Got: "${parsed.APP_URL}"`,
    );
  }
}

// EK4-04: without this date an ordinary Team purchase has no seat number and lets every member in, so Team seats do not
// start without it.
if (parsed.TEAM_SEATS === "true" && !parsed.TEAM_SINGLE_SEAT_SINCE) {
  throw new Error("TEAM_SEATS=true needs TEAM_SINGLE_SEAT_SINCE: the day the sale of Team seats starts (YYYY-MM-DD).");
}

// Safety: JWT_SECRET should be cryptographically strong in production
if (parsed.NODE_ENV === "production" && parsed.JWT_SECRET.length < 64) {
  console.warn("WARNING: JWT_SECRET is shorter than 64 characters. Use a strong random secret in production.");
}

// Safety: refuse well-known placeholders for *every* signing secret so a
// half-configured deployment can't go live with a publicly-known key
// inherited from .env.example. The placeholders here match the exact
// strings shipped in .env.example; rolling either secret means swapping
// the literal too. JWT_SECRET protects every session; LICENSE_JWT_SECRET
// protects the offline DRM tokens that gate paid exports.
if (parsed.NODE_ENV === "production") {
  const secretPlaceholders = ["change-me", "your-32-character", "please_generate", "replace_me"];
  for (const placeholder of secretPlaceholders) {
    if (parsed.JWT_SECRET.toLowerCase().includes(placeholder)) {
      throw new Error(
        `JWT_SECRET appears to be a placeholder ("${placeholder}" detected). ` +
          "Generate a real secret with: openssl rand -hex 32",
      );
    }
    if (
      parsed.LICENSE_JWT_SECRET &&
      parsed.LICENSE_JWT_SECRET.toLowerCase().includes(placeholder)
    ) {
      throw new Error(
        `LICENSE_JWT_SECRET appears to be a placeholder ("${placeholder}" detected). ` +
          "Generate a real secret with: openssl rand -hex 32",
      );
    }
  }
}

// Safety: ENCRYPTION_KEY must not be a placeholder in production (ISS-008).
// A leaked DB dump + a placeholder key = trivial decryption of every customer's
// HubSpot / Stripe / Claude API key. Real keys are generated with
// `openssl rand -hex 32`. The encryption module also enforces this at
// derive-time, but we fail fast at boot to avoid a deceptively-healthy
// process that explodes the moment the first credential is decrypted.
if (parsed.NODE_ENV === "production") {
  const lower = parsed.ENCRYPTION_KEY.toLowerCase();
  const placeholders = ["change-me", "your-32-character", "please_generate", "replace_me"];
  for (const placeholder of placeholders) {
    if (lower.includes(placeholder)) {
      throw new Error(
        `ENCRYPTION_KEY appears to be a placeholder ("${placeholder}" detected). ` +
          "Generate a real key with: openssl rand -hex 32",
      );
    }
  }
}

// Google Play purchase verification and RTDN admission are independent
// provider gates. A Play service account may be configured before the Pub/Sub
// push identity exists (for example while the mobile release is still held).
// Keep the API available in that state. verifyPubSubPushToken remains the
// fail-closed boundary: without both workload bindings every RTDN request is
// rejected before token verification or any downstream mutation.

// Resolve API_PUBLIC_URL when unset. In production the API is reachable on
// the APP_URL origin (nginx proxies /api/v1 → :8080 — live-verified); in
// dev/test the API serves directly on localhost:<API_PORT>. Trailing slashes
// are stripped so `${env.API_PUBLIC_URL}/api/v1/...` concatenation is safe.
parsed.API_PUBLIC_URL = (
  parsed.API_PUBLIC_URL ??
  (parsed.NODE_ENV === "production" ? parsed.APP_URL : `http://localhost:${parsed.API_PORT}`)
).replace(/\/+$/, "");

export const env: Env = parsed;
