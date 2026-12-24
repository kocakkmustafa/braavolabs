/**
 * ENT-07 activation inventory — pure classification and the script's argument/URL handling.
 * No database: intake-inventory.db.test.ts runs the read against real Postgres.
 */
import { describe, it, expect } from "vitest";
import { classifyPipeline, renderText, reportCompany, summarize } from "../intake-inventory";
import { withGrant, withRevokedGrant } from "../intake-source";
import { InventoryError, main, parseArgs, pickUrl, readOnlyUrl, safeErrorMessage } from "../../../scripts/ent-07-intake-inventory";

const ACTIVE = { status: "ACTIVE", config: { webhookSecret: "company-secret-value" } };
const pipe = (id: string, config: unknown, enabled = true) => ({ id, companyId: "c1", enabled, config });

const githubIssue = { webhookTemplate: { templateId: "github-issue-created", provider: "GitHub", eventType: "issues" } };
const githubPush = { webhookTemplate: { templateId: "github-push", provider: "GitHub", eventType: "push" } };

describe("classifyPipeline", () => {
  it("generic declared pipeline continues on the company secret", () => {
    expect(classifyPipeline(pipe("p", githubPush), ACTIVE).verdict).toBe("continues");
    expect(classifyPipeline(pipe("p", { webhookEvents: ["orders.create"] }), ACTIVE).verdict).toBe("continues");
  });

  it("intake pipeline without a grant stops until granted", () => {
    const r = classifyPipeline(pipe("p", githubIssue), ACTIVE);
    expect(r).toMatchObject({ verdict: "stops_until_granted", intakeSources: ["github"], oto09: "allowed" });
  });

  it("intake pipeline with an active grant needs the sender to switch; a revoked grant counts as none", () => {
    const { config } = withGrant(ACTIVE.config, "jira", "u1", new Date());
    const jira = { webhookEvents: ["jira:issue_created"] };
    expect(classifyPipeline(pipe("p", jira), { status: "ACTIVE", config }).verdict).toBe("stops_until_sender_switches");
    const revoked = withRevokedGrant(config, "jira", "u1", new Date());
    expect(classifyPipeline(pipe("p", jira), { status: "ACTIVE", config: revoked }).verdict).toBe("stops_until_granted");
  });

  it("OTO-09 refusals come first: no declared events, email-capable template", () => {
    expect(classifyPipeline(pipe("p", {}), ACTIVE)).toMatchObject({ verdict: "stops_oto09_undeclared", oto09: "event_not_declared" });
    // An undeclared pipeline with an intake label still stops at OTO-09, not at ENT-07.
    expect(classifyPipeline(pipe("p", { webhookSource: "slack" }), ACTIVE).verdict).toBe("stops_oto09_undeclared");
    expect(
      classifyPipeline(pipe("p", { webhookTemplate: { templateId: "intercom-conversation-started" } }), ACTIVE),
    ).toMatchObject({ verdict: "stops_oto09_email", oto09: "email_origin_unverified" });
  });

  it("a pipeline mapping to two sources is ambiguous", () => {
    const r = classifyPipeline(pipe("p", { webhookEvents: ["issues", "message.channels"] }), ACTIVE);
    expect(r).toMatchObject({ verdict: "stops_ambiguous", intakeSources: ["github", "slack"] });
  });

  it("a company without a webhookSecret receives nothing today (403), so nothing stops", () => {
    expect(classifyPipeline(pipe("p", githubIssue), { status: "ACTIVE", config: {} }).verdict).toBe("not_receiving");
  });

  it("disabled pipelines and non-ACTIVE companies are not receiving", () => {
    expect(classifyPipeline(pipe("p", githubIssue, false), ACTIVE).verdict).toBe("not_receiving");
    expect(classifyPipeline(pipe("p", githubIssue), { ...ACTIVE, status: "PAUSED" }).verdict).toBe("not_receiving");
  });

  it("counts every delivery today and only bound events for OTO-09", () => {
    const r = classifyPipeline(pipe("p", githubIssue), ACTIVE, { issues: 3, push: 5 });
    expect(r).toMatchObject({ deliveriesToday: 8, deliveriesDeclared: 3, deliveriesUndeclared: 5 });
    // A generic pipeline that only gets events it does not declare still "continues", but its traffic is flagged.
    expect(classifyPipeline(pipe("p", githubPush), ACTIVE, { pull_request: 4 })).toMatchObject({ verdict: "continues", deliveriesUndeclared: 4 });
    expect(classifyPipeline(pipe("p", githubIssue, false), ACTIVE, { issues: 3 }).deliveriesToday).toBe(0);
  });
});

describe("reportCompany / summarize / renderText", () => {
  it("lists grants needed and senders to switch, never a secret", () => {
    const { config, secret } = withGrant(ACTIVE.config, "slack", "u1", new Date());
    const company = { id: "c1", tenantId: "t1", slug: "acme", status: "ACTIVE", config };
    const r = reportCompany(company, [
      pipe("p1", githubIssue),
      pipe("p2", { webhookEvents: ["message.channels"] }),
      pipe("p3", githubPush),
    ], { issues: 1 });
    expect(r.grantsNeeded).toEqual(["github"]);
    expect(r.sendersToSwitch).toEqual(["slack"]);
    expect(r.webhookSecretConfigured).toBe(true);
    expect(r.grants.find((g) => g.source === "slack")?.state).toBe("active");
    const s = summarize([r]);
    expect(s).toMatchObject({ companies: 1, companiesAffected: 1 });
    expect(s.pipelines).toMatchObject({ continues: 1, stops_until_granted: 1, stops_until_sender_switches: 1 });
    expect(s.pipelinesWithUndeclaredTraffic).toBe(2); // the slack and push pipelines got an issues delivery
    expect(s.grantsNeeded.github).toBe(1);
    const text = renderText([r], s, 30) + JSON.stringify(r);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("company-secret-value");
    expect(text).toContain("GRANT BEFORE FLAG: github");
  });

  it("a company with only generic pipelines is not affected", () => {
    const r = reportCompany({ id: "c2", tenantId: "t", slug: "s", status: "ACTIVE", config: {} }, [pipe("p", githubPush)]);
    expect(summarize([r]).companiesAffected).toBe(0);
    expect(r.webhookSecretConfigured).toBe(false);
  });
});

describe("script arguments and connection", () => {
  it("defaults to a dry run and validates arguments", () => {
    expect(parseArgs([])).toEqual({ execute: false, json: false, sinceDays: 30 });
    expect(parseArgs(["--execute", "--json", "--since-days", "0"])).toEqual({ execute: true, json: true, sinceDays: 0 });
    expect(() => parseArgs(["--write"])).toThrow(/Unknown argument/);
    expect(() => parseArgs(["--since-days", "-1"])).toThrow();
  });

  it("picks the inventory URL first, then the owner, then the runtime", () => {
    expect(pickUrl({ DATABASE_URL: "postgresql://a/x", MIGRATE_DATABASE_URL: "postgresql://b/x" }).name).toBe("MIGRATE_DATABASE_URL");
    expect(pickUrl({ DATABASE_URL: "postgresql://a/x", INVENTORY_DATABASE_URL: "postgresql://c/x" }).name).toBe("INVENTORY_DATABASE_URL");
    expect(() => pickUrl({})).toThrow(/No database URL/);
  });

  it("forces read-only sessions and refuses to override an existing options parameter", () => {
    const u = new URL(readOnlyUrl("postgresql://u:p@h:5432/db?schema=public"));
    expect(u.searchParams.get("options")).toBe("-c default_transaction_read_only=on -c app.system_scope=on");
    expect(u.searchParams.get("schema")).toBe("public");
    expect(() => readOnlyUrl("postgresql://h/db?options=-c%20x%3Dy")).toThrow(/already sets/);
  });

  it("driver errors print only a code, never host or user", () => {
    const err = Object.assign(new Error("Authentication failed against database server at `db.internal`, the provided database credentials for `aicos` are not valid"), { errorCode: "P1000" });
    const out = safeErrorMessage(err);
    expect(out).toContain("P1000");
    expect(out).not.toContain("db.internal");
    expect(out).not.toContain("aicos");
    expect(safeErrorMessage(new InventoryError("Unknown argument: --x"))).toBe("Unknown argument: --x");
  });

  it("dry run connects to nothing and prints no URL value", async () => {
    const out = await main([], { DATABASE_URL: "postgresql://user:hunter2@db.internal:5432/prod" });
    expect(out).toContain("DRY RUN");
    expect(out).toContain("DATABASE_URL");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("db.internal");
  });
});
