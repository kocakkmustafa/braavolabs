/**
 * ENT-07 (BRA-519) — per-source intake classification, decision and grants.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  activeSourceSecret, decideIntake, describeGrants, intakeSourcesOf, isIntakeSourceId,
  sourceIntakeAuthEnabled, withGrant, withRevokedGrant,
} from "../intake-source";

const tpl = (templateId: string, provider?: string, eventType?: string) =>
  ({ webhookTemplate: { templateId, provider, eventType } });

describe("sourceIntakeAuthEnabled", () => {
  afterEach(() => {
    delete process.env.SOURCE_INTAKE_AUTH;
    delete process.env.TRIGGER_ORIGIN_GATE;
  });
  it("is OFF by default and needs the OTO-09 gate as well", () => {
    expect(sourceIntakeAuthEnabled()).toBe(false);
    process.env.SOURCE_INTAKE_AUTH = "true";
    expect(sourceIntakeAuthEnabled()).toBe(false);
    process.env.TRIGGER_ORIGIN_GATE = "true";
    expect(sourceIntakeAuthEnabled()).toBe(true);
    process.env.SOURCE_INTAKE_AUTH = "1";
    expect(sourceIntakeAuthEnabled()).toBe(false);
  });
});

describe("intakeSourcesOf", () => {
  it("classifies catalog issue and chat templates by source", () => {
    expect([...intakeSourcesOf(tpl("github-issue-created"))]).toEqual(["github"]);
    expect([...intakeSourcesOf(tpl("jira-issue-created"))]).toEqual(["jira"]);
    expect([...intakeSourcesOf(tpl("slack-message-posted"))]).toEqual(["slack"]);
    expect([...intakeSourcesOf(tpl("slack-reaction-added"))]).toEqual(["slack"]);
    expect([...intakeSourcesOf(tpl("twilio-sms-received"))]).toEqual(["twilio"]);
    expect([...intakeSourcesOf(tpl("intercom-conversation-started"))]).toEqual(["intercom"]);
    expect([...intakeSourcesOf(tpl("hubspot-ticket-created"))]).toEqual(["hubspot"]);
  });

  it("does not classify non-intake templates (push, orders, payments, custom)", () => {
    for (const id of ["github-push", "github-pull-request", "shopify-order-created", "stripe-invoice-paid", "custom-generic-json"]) {
      expect(intakeSourcesOf(tpl(id)).size).toBe(0);
    }
    expect(intakeSourcesOf(undefined).size).toBe(0);
    expect(intakeSourcesOf({ webhookEvents: ["order.created"] }).size).toBe(0);
  });

  it("uses the stored copy too: a tampered templateId does not launder an intake event", () => {
    expect([...intakeSourcesOf(tpl("github-push", "GitHub", "issues"))].sort()).toEqual(["github"]);
    expect([...intakeSourcesOf(tpl("nope", "Slack", "message"))]).toEqual(["slack"]);
    // An intake event under a non-matching provider still maps to its source.
    expect([...intakeSourcesOf(tpl("nope", "Custom", "jira:issue_created"))]).toEqual(["jira"]);
  });

  it("reads declared events and the webhookSource label", () => {
    expect([...intakeSourcesOf({ webhookEvents: ["issues"] })]).toEqual(["github"]);
    expect([...intakeSourcesOf({ webhookEvents: ["sms.received"] })]).toEqual(["twilio"]);
    expect([...intakeSourcesOf({ webhookSource: "slack" })]).toEqual(["slack"]);
    expect(intakeSourcesOf({ webhookSource: "email" }).size).toBe(0);
  });

  it("catches intake events by family, not only by exact catalog spelling", () => {
    const one = (events: string[]) => [...intakeSourcesOf({ webhookEvents: events })];
    expect(one(["issues.opened"])).toEqual(["github"]);
    expect(one(["issue_comment.created"])).toEqual(["github"]);
    expect(one(["jira:comment_created"])).toEqual(["jira"]);
    expect(one(["message.im"])).toEqual(["slack"]);
    expect(one(["message.channels"])).toEqual(["slack"]);
    expect(one(["event_callback"])).toEqual(["slack"]);
    expect(one(["sms.delivered"])).toEqual(["twilio"]);
    expect(one(["conversation.user.created"])).toEqual(["intercom"]);
    expect(one(["ticket.propertyChange"])).toEqual(["hubspot"]);
    // GitHub and HubSpot non-intake events stay generic.
    expect(one(["pull_request", "push", "deployment_status", "release", "deal.propertychange", "contact.creation"])).toEqual([]);
    expect(one(["messages_export", "issuer.updated"])).toEqual([]);
    expect(one(["comment_created"])).toEqual(["jira"]);
    expect(one(["worklog_updated"])).toEqual(["jira"]);
    expect(one(["inbound_sms"])).toEqual(["twilio"]);
    expect(one(["discussion_comment"])).toEqual(["github"]);
  });

  it("an intake-only provider makes any of its events intake; the label is case-insensitive", () => {
    expect([...intakeSourcesOf(tpl("x", "Jira", "comment_created"))]).toEqual(["jira"]);
    expect([...intakeSourcesOf(tpl("x", "Slack", "team_join"))]).toEqual(["slack"]);
    // Intercom is decided by event: a user signup is not chat.
    expect(intakeSourcesOf(tpl("intercom-user-created")).size).toBe(0);
    // An intake-only provider wins over another source's event family.
    expect([...intakeSourcesOf(tpl("x", "Twilio", "message.received"))]).toEqual(["twilio"]);
    expect([...intakeSourcesOf(tpl("x", "Jira", "issue_property_set"))]).toEqual(["jira"]);
    expect([...intakeSourcesOf({ webhookSource: "Twilio" })]).toEqual(["twilio"]);
    expect(intakeSourcesOf(tpl("x", "GitHub", "push")).size).toBe(0);
  });

  it("reports every source of a pipeline that maps to several", () => {
    expect([...intakeSourcesOf({ ...tpl("github-issue-created"), webhookEvents: ["message"] })].sort())
      .toEqual(["github", "slack"]);
  });
});

describe("decideIntake", () => {
  const issue = tpl("github-issue-created");
  it("company secret starts a generic pipeline, never an intake pipeline", () => {
    expect(decideIntake({ webhookEvents: ["order.created"] }, null)).toEqual({ allow: true, source: null });
    expect(decideIntake(issue, null)).toEqual({ allow: false, reason: "intake_source_unverified" });
  });
  it("a source grant starts only its own source's intake pipeline", () => {
    expect(decideIntake(issue, "github")).toEqual({ allow: true, source: "github" });
    expect(decideIntake(issue, "slack")).toEqual({ allow: false, reason: "intake_source_mismatch" });
    expect(decideIntake({ webhookEvents: ["order.created"] }, "github"))
      .toEqual({ allow: false, reason: "source_grant_not_for_pipeline" });
  });
  it("an ambiguous pipeline runs on no delivery", () => {
    const both = { ...issue, webhookEvents: ["message"] };
    expect(decideIntake(both, "github")).toEqual({ allow: false, reason: "intake_source_ambiguous" });
    expect(decideIntake(both, null)).toEqual({ allow: false, reason: "intake_source_ambiguous" });
  });
});

describe("source grants", () => {
  const now = new Date("2026-12-21T00:00:00Z");
  it("grant, rotate and revoke; the secret never appears in the description", () => {
    expect(isIntakeSourceId("github")).toBe(true);
    expect(isIntakeSourceId("toString")).toBe(false);
    expect(isIntakeSourceId("email")).toBe(false);

    const base = { webhookSecret: "x", niche: "n" };
    const first = withGrant(base, "github", "admin-1", now);
    expect(first.secret).toMatch(/^[a-f0-9]{64}$/);
    expect(first.config.webhookSecret).toBe("x");
    expect(first.config.niche).toBe("n");
    expect(activeSourceSecret(first.config, "github")).toBe(first.secret);
    expect(activeSourceSecret(first.config, "slack")).toBeUndefined();

    const rotated = withGrant(first.config, "github", "admin-2", now);
    expect(rotated.secret).not.toBe(first.secret);
    expect(activeSourceSecret(rotated.config, "github")).toBe(rotated.secret);

    const described = describeGrants(rotated.config);
    expect(JSON.stringify(described)).not.toContain(rotated.secret);
    expect(described.find((d) => d.source === "github")).toMatchObject({ active: true, kind: "issue" });
    expect(described.find((d) => d.source === "slack")).toMatchObject({ active: false, kind: "chat" });

    const revoked = withRevokedGrant(rotated.config, "github", "admin-3", now)!;
    expect(activeSourceSecret(revoked, "github")).toBeUndefined();
    expect(JSON.stringify(revoked)).not.toContain(rotated.secret);
    expect(describeGrants(revoked).find((d) => d.source === "github")).toMatchObject({ active: false, revokedAt: now.toISOString() });
    expect(withRevokedGrant(revoked, "github", "admin-3", now)).toBeUndefined();
    expect(withRevokedGrant(base, "slack", "admin-3", now)).toBeUndefined();
  });

  it("a malformed stored secret is no grant", () => {
    expect(activeSourceSecret({ intakeSources: { github: { secret: "short" } } }, "github")).toBeUndefined();
    expect(activeSourceSecret({ intakeSources: "x" }, "github")).toBeUndefined();
    expect(activeSourceSecret(null, "github")).toBeUndefined();
  });
});
