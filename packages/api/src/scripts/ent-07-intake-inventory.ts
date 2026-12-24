/**
 * ENT-07 activation preparation: which intake pipelines and sources exist per company, and
 * which would stop when SOURCE_INTAKE_AUTH (with TRIGGER_ORIGIN_GATE) is turned on.
 * Runbook: docs/ent-07-activation.md.
 *
 *   node dist/scripts/ent-07-intake-inventory.js                      # dry run: prints the plan, no connection
 *   node dist/scripts/ent-07-intake-inventory.js --execute [--json] [--since-days 30]
 *
 * Read only, always: there is no write mode. Without --execute nothing connects. With --execute
 * the client opens a session with `default_transaction_read_only=on`, so even a bug here cannot
 * write; the code itself only runs findMany/groupBy (and binds the tenant for webhook_credentials,
 * whose policy shows nothing without it).
 *
 * Connection: INVENTORY_DATABASE_URL, else MIGRATE_DATABASE_URL (schema owner), else DATABASE_URL.
 * Only the variable NAME is printed, never the value. As the restricted `aicos_app` role it sees
 * every tenant only while the companies/pipelines/activity_log policies stay fail-open with
 * `app.tenant_id` unset (they are today); prefer the owner and compare the company count.
 *
 * Output: company and pipeline ids, slug, status, grant state (active/inactive/none),
 * webhookSecret configured yes/no, event delivery counts, verdicts. Never a secret, a pipeline
 * name, a payload or a config value.
 */
import { PrismaClient } from "@prisma/client";
import {
  renderText, reportCompany, summarize,
  type CompanyReport, type CompanyRow, type EventCounts, type PipelineRow,
} from "../modules/webhook/intake-inventory";
import { credentialView } from "../modules/webhook/credential-store";
import { GRANTS_KEY } from "../modules/webhook/intake-source";

/** Errors whose message is ours (no connection detail); anything else is reduced to a code. */
export class InventoryError extends Error {}

/** A printable failure line: our own messages as is, driver errors only by code (no host or user). */
export function safeErrorMessage(error: unknown): string {
  if (error instanceof InventoryError) return error.message;
  const code = error !== null && typeof error === "object" ? (error as { errorCode?: unknown; code?: unknown }).errorCode ?? (error as { code?: unknown }).code : undefined;
  const name = error instanceof Error ? error.constructor.name : "unknown";
  return `database or runtime error (${name}${typeof code === "string" && /^[A-Z0-9_]{1,16}$/.test(code) ? ` ${code}` : ""}); details withheld so no connection data is printed`;
}

export type Args = { execute: boolean; json: boolean; sinceDays: number };

export function parseArgs(argv: string[]): Args {
  const out: Args = { execute: false, json: false, sinceDays: 30 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--execute") out.execute = true;
    else if (a === "--dry-run") out.execute = false;
    else if (a === "--json") out.json = true;
    else if (a === "--since-days" && argv[i + 1] !== undefined) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0 || n > 365) throw new InventoryError("--since-days must be an integer 0..365");
      out.sinceDays = n;
    } else throw new InventoryError(`Unknown argument: ${a}`);
  }
  return out;
}

const URL_VARS = ["INVENTORY_DATABASE_URL", "MIGRATE_DATABASE_URL", "DATABASE_URL"] as const;

export function pickUrl(env: NodeJS.ProcessEnv = process.env): { name: string; url: string } {
  for (const name of URL_VARS) {
    const url = env[name];
    if (url) return { name, url };
  }
  throw new InventoryError(`No database URL: set one of ${URL_VARS.join(", ")}`);
}

/**
 * The same URL with every transaction of the session read only (libpq `options`). It also declares system scope: the
 * inventory reads every tenant, and as the runtime role it would report zero once row security is fail-closed.
 */
export function readOnlyUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new InventoryError("Database URL is not a valid URL");
  }
  if (u.searchParams.has("options")) {
    throw new InventoryError("Database URL already sets `options`; remove it so the read-only session option can be applied");
  }
  u.searchParams.set("options", "-c default_transaction_read_only=on -c app.system_scope=on");
  return u.toString();
}

export function readOnlyClient(url: string): PrismaClient {
  return new PrismaClient({ datasources: { db: { url: readOnlyUrl(url) } } });
}

const BATCH = 500;

function hasGrantKey(config: unknown): boolean {
  return config !== null && typeof config === "object" && !Array.isArray(config) && GRANTS_KEY in (config as object);
}

/** Read the rows and build the report. `client` should be a read-only client. */
export async function inventory(client: PrismaClient, sinceDays: number, now = new Date()) {
  // WEBHOOK pipelines (enabled or not), paged by id.
  const pipelinesByCompany = new Map<string, PipelineRow[]>();
  let cursor: string | undefined;
  for (;;) {
    const page = await client.pipeline.findMany({
      where: { trigger: "WEBHOOK" },
      select: { id: true, companyId: true, enabled: true, config: true },
      orderBy: { id: "asc" },
      take: BATCH,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    for (const p of page) {
      const list = pipelinesByCompany.get(p.companyId) ?? [];
      list.push(p);
      pipelinesByCompany.set(p.companyId, list);
    }
    if (page.length < BATCH) break;
    cursor = page[page.length - 1].id;
  }

  // Companies: those with WEBHOOK pipelines, plus any company that already holds a grant key
  // (possible through the company-create gap, intake-source.md gap 2). Paged scan of all.
  const companies: CompanyRow[] = [];
  let ccursor: string | undefined;
  let scanned = 0;
  for (;;) {
    const page = await client.company.findMany({
      select: { id: true, tenantId: true, slug: true, status: true, config: true },
      orderBy: { id: "asc" },
      take: BATCH,
      ...(ccursor ? { skip: 1, cursor: { id: ccursor } } : {}),
    });
    scanned += page.length;
    for (const c of page) if (pipelinesByCompany.has(c.id) || hasGrantKey(c.config)) companies.push(c);
    if (page.length < BATCH) break;
    ccursor = page[page.length - 1].id;
  }

  // Deliveries per company and event in the window: the router writes `webhook.<event>`
  // (actor webhook, resource company) for every verified delivery.
  const events = new Map<string, EventCounts>();
  if (sinceDays > 0) {
    const since = new Date(now.getTime() - sinceDays * 86_400_000);
    const rows = await client.activityLog.groupBy({
      by: ["resourceId", "action"],
      where: {
        actor: "webhook",
        resource: "company",
        action: { startsWith: "webhook." },
        NOT: { action: "webhook.origin_gate" },
        createdAt: { gte: since },
      },
      _count: { _all: true },
    });
    for (const r of rows) {
      if (!r.resourceId) continue;
      const m: EventCounts = events.get(r.resourceId) ?? Object.create(null);
      m[r.action.slice("webhook.".length)] = r._count._all;
      events.set(r.resourceId, m);
    }
  }

  // ENT-07 w: grants kept in webhook_credentials show their real state. Values are opened to see whether they can be, never printed.
  const reports: CompanyReport[] = [];
  const unreadableCredentials: string[] = [];
  for (const c of companies) {
    const view = await credentialView(c, (where) => client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${where.tenantId}, true)`;
      return tx.webhookCredential.findMany({ where });
    }));
    if (view.missing || view.unopened()) unreadableCredentials.push(c.id);
    reports.push(reportCompany(view.company, pipelinesByCompany.get(c.id) ?? [], events.get(c.id) ?? {}));
  }
  const orphanPipelines = [...pipelinesByCompany.keys()].filter((id) => !companies.some((c) => c.id === id)).length;
  return { reports, summary: summarize(reports), companiesScanned: scanned, orphanPipelineCompanies: orphanPipelines, unreadableCredentials };
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const args = parseArgs(argv);
  const { name, url } = pickUrl(env);
  if (!args.execute) {
    readOnlyUrl(url); // validate now, so the real run does not fail on the URL
    return [
      "ENT-07 activation inventory · DRY RUN (nothing connected, nothing read)",
      `would connect with ${name} (value not shown), session option default_transaction_read_only=on`,
      "would read: pipelines (trigger WEBHOOK: id, company, enabled, config), companies (id, tenant, slug, status, config),",
      `            activity_log webhook deliveries of the last ${args.sinceDays} days (counts per company and event)`,
      "would print: per company the intake sources, grant state, and the verdict per pipeline; no secrets",
      "run again with --execute to read",
      "",
    ].join("\n");
  }
  const client = readOnlyClient(url);
  try {
    const result = await inventory(client, args.sinceDays);
    if (args.json) {
      return JSON.stringify({ connection: name, windowDays: args.sinceDays, ...result }) + "\n";
    }
    const head =
      `connection ${name} · companies scanned ${result.companiesScanned}` +
      (result.orphanPipelineCompanies ? ` · WARNING ${result.orphanPipelineCompanies} company ids of WEBHOOK pipelines not visible (row-level security? use the owner role)` : "") +
      (result.unreadableCredentials.length ? ` · WARNING stored credentials missing or not readable with this ENCRYPTION_KEY, shown as not granted: ${result.unreadableCredentials.join(", ")}` : "") +
      "\n";
    return head + renderText(result.reports, result.summary, args.sinceDays);
  } finally {
    await client.$disconnect();
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((out) => { process.stdout.write(out); process.exit(0); })
    .catch((error: unknown) => {
      process.stderr.write(`ent-07-intake-inventory failed: ${safeErrorMessage(error)}\n`);
      process.exit(1);
    });
}
