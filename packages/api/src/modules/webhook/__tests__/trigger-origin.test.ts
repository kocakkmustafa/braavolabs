/** OTO-09 (BRA-518) — pure decision rules of the trigger origin gate. */
import { describe, it, expect, afterEach } from "vitest";
import { canonicalEvent, decideTrigger, originEvidence, triggerOriginGateEnabled } from "../trigger-origin";

describe("decideTrigger", () => {
  it("allows only declared events (template eventType or webhookEvents)", () => {
    expect(decideTrigger({ webhookEvents: ["a", "b"] }, "b")).toEqual({ allow: true, source: "signed_webhook" });
    expect(decideTrigger({ webhookTemplate: { templateId: "github-push", provider: "GitHub", eventType: "push" } }, "push").allow).toBe(true);
    expect(decideTrigger({ webhookEvents: ["a"] }, "b")).toEqual({ allow: false, reason: "event_not_bound" });
  });

  it("refuses undeclared pipelines, including missing, null and malformed configs", () => {
    for (const cfg of [undefined, null, {}, [], "x", { webhookEvents: "a" }, { webhookEvents: [1, ""] }, { webhookTemplate: { eventType: "" } }]) {
      expect(decideTrigger(cfg, "a")).toEqual({ allow: false, reason: "event_not_declared" });
    }
  });

  it("refuses email sources even when the event is declared", () => {
    expect(decideTrigger({ webhookSource: "email", webhookEvents: ["inbound"] }, "inbound")).toEqual({ allow: false, reason: "email_origin_unverified" });
    for (const id of ["sendgrid-email-delivered", "sendgrid-email-bounced", "sendgrid-email-opened", "mailchimp-subscriber-added"]) {
      // Catalog provider wins over a tampered stored copy.
      expect(decideTrigger({ webhookTemplate: { templateId: id, provider: "Shopify", eventType: "x" } }, "x").allow).toBe(false);
    }
    // Unknown template id: the stored provider still counts, case-insensitively.
    expect(decideTrigger({ webhookTemplate: { templateId: "custom", provider: "SENDGRID", eventType: "x" } }, "x")).toEqual({ allow: false, reason: "email_origin_unverified" });
  });

  it("a tampered templateId does not launder a stored email provider", () => {
    expect(decideTrigger({ webhookTemplate: { templateId: "github-push", provider: "SendGrid", eventType: "push" } }, "push")).toEqual({ allow: false, reason: "email_origin_unverified" });
  });

  it("refuses email-capable channels (Intercom conversation, HubSpot ticket, Zapier catch hook)", () => {
    for (const id of ["intercom-conversation-started", "hubspot-ticket-created", "zapier-catch-hook"]) {
      expect(decideTrigger({ webhookTemplate: { templateId: id, eventType: "x" }, webhookEvents: ["x"] }, "x")).toEqual({ allow: false, reason: "email_origin_unverified" });
    }
  });

  it("catalog eventTypes the route cannot carry are matched in canonical form", () => {
    expect(canonicalEvent("orders/create")).toBe("orders_create");
    expect(canonicalEvent("jira:issue_created")).toBe("jira_issue_created");
    expect(canonicalEvent("deal.propertyChange")).toBe("deal.propertychange");
    const shopify = { webhookTemplate: { templateId: "shopify-order-created", provider: "Shopify", eventType: "orders/create" } };
    expect(decideTrigger(shopify, "orders_create")).toEqual({ allow: true, source: "signed_webhook" });
    // The catalog eventType counts even if the stored copy was edited.
    expect(decideTrigger({ webhookTemplate: { ...shopify.webhookTemplate, eventType: "other" } }, "orders_create").allow).toBe(true);
    expect(decideTrigger(shopify, "orders_paid")).toEqual({ allow: false, reason: "event_not_bound" });
    expect(decideTrigger({ webhookTemplate: { templateId: "jira-issue-created-x", provider: "Jira", eventType: "jira:issue_created" } }, "jira_issue_created").allow).toBe(true);
  });

  it("origin evidence never claims email authentication", () => {
    expect(originEvidence("e", 42)).toEqual({ kind: "signed_webhook", scheme: "hmac-sha256", signedAtMs: 42, event: "e", emailAuthenticated: false });
  });
});

describe("triggerOriginGateEnabled", () => {
  afterEach(() => { delete process.env.TRIGGER_ORIGIN_GATE; });
  it("is OFF unless exactly 'true'", () => {
    expect(triggerOriginGateEnabled()).toBe(false);
    process.env.TRIGGER_ORIGIN_GATE = "1";
    expect(triggerOriginGateEnabled()).toBe(false);
    process.env.TRIGGER_ORIGIN_GATE = "true";
    expect(triggerOriginGateEnabled()).toBe(true);
  });
});
