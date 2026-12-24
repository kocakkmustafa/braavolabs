import React from "react";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EgressRulesPanel, type EgressPanelProps } from "../components/EgressRulesCard";
import { api, ApiRequestError } from "./api";
import { EGRESS_PURPOSES, egressErrorKey, egressHidden, parseEgressView, type EgressRulesView } from "./egress-rules";
import { captureAuthSession } from "./store";

const rule = { id: "r1", purpose: "llm" as const, origin: "https://llm.example", pathPrefix: "/v1", methods: ["GET", "POST"] };
const view: EgressRulesView = {
  enforced: false, canApprove: true, rules: [rule],
  pending: [
    { purpose: "sso", source: "OIDC", url: "https://login.example/oauth", methods: ["POST"], approvable: true },
    { purpose: "external", source: "N8N", url: "http://localhost:5678/", methods: ["GET", "POST"], approvable: false },
  ],
};
const echo = (key: string, values?: Record<string, string>) => (values ? `${key}(${Object.values(values).join()})` : key);
const nothing = () => undefined;
const draw = (over: Partial<EgressPanelProps> = {}) => renderToStaticMarkup(
  <EgressRulesPanel view={view} t={echo} busy={false} confirming={null} notice={null}
    purpose="llm" url="" onPurpose={nothing} onUrl={nothing} onApprove={nothing} onRemove={nothing} {...over} />);

describe("the card", () => {
  it("shows approvals, what is not approved, and offers approval only where it is possible", () => {
    const html = draw();
    for (const s of ["https://llm.example/v1", "https://login.example/oauth", "http://localhost:5678/", "enforcedOff", "removeNamed(https://llm.example/v1)"]) {
      expect(html).toContain(s);
    }
    expect(html).toContain('aria-label="approveNamed(https://login.example/oauth)"');
    expect(html).not.toContain("approveNamed(http://localhost:5678/)");
    expect(html).toContain("notApprovable");
    expect(draw({ view: { ...view, enforced: true } })).toContain("enforcedOn");
  });

  it("an administrator sees and removes, but gets no way to approve", () => {
    const html = draw({ view: { ...view, canApprove: false } });
    expect(html).toContain("ownerOnly");
    expect(html).toContain("removeNamed");
    expect(html).not.toContain("approveNamed");
    expect(html).not.toContain("<form");
  });

  it("asks once more before removing, and announces failures", () => {
    expect(draw({ confirming: "r1" })).toContain("removeConfirmNamed(https://llm.example/v1)");
    expect(draw({ notice: { kind: "alert", text: "no" } })).toContain('role="alert"');
  });
});

describe("requests and failures", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("an answer of another shape fails the request instead of reaching the page", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));
    await expect(api.egressRules(captureAuthSession().token ?? "")).rejects.toThrow("Unexpected egress rules answer");
    for (const bad of [null, [], {}, { ...view, rules: [null] }, { ...view, pending: undefined }, { ...view, canApprove: "yes" }]) {
      expect(() => parseEgressView(bad)).toThrow();
    }
    expect(parseEgressView(view)).toEqual(view);
  });

  it("calls the three routes", async () => {
    const session = captureAuthSession().token ?? "";
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "DELETE" ? new Response(null, { status: 204 }) : new Response(JSON.stringify(view), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.egressRules(session)).resolves.toEqual(view);
    await api.approveEgressRule(session, { purpose: "llm", url: "https://llm.example/v1" });
    await api.removeEgressRule(session, "r/1");
    expect(fetchMock.mock.calls.map(([u, i]) => `${i?.method ?? "GET"} ${u.replace(/^.*\/egress-rules/, "/egress-rules")}`))
      .toEqual(["GET /egress-rules", "POST /egress-rules", "DELETE /egress-rules/r%2F1"]);
  });

  it("hides itself when switched off or not allowed, but not on a failure", () => {
    expect([404, 403, 500, 0].map(s => egressHidden(new ApiRequestError(s, "x")))).toEqual([true, true, false, false]);
    expect(egressErrorKey(new ApiRequestError(409, "x", "EGRESS_RULE_EXISTS"))).toBe("errExists");
    expect(egressErrorKey(new Error("x"))).toBeUndefined();
  });
});

describe("texts", () => {
  const dir = join(__dirname, "../messages");
  const read = (file: string) => (JSON.parse(readFileSync(join(dir, file), "utf8")) as { app: { egress: Record<string, string> } }).app.egress;

  it("every text the card uses exists in every locale", () => {
    const source = readFileSync(join(__dirname, "../components/EgressRulesCard.tsx"), "utf8");
    const used = [...source.matchAll(/\b(?:t|copy)\("([A-Za-z]+)"/g)].map(m => m[1]!).concat(
      "enforcedOn", "enforcedOff", "approved", "removed", "remove", "removeNamed", "removeConfirm", "removeConfirmNamed",
      "errInvalid", "errExists", "errLimit", "errConflict", ...EGRESS_PURPOSES.map(p => `purpose_${p}`));
    const en = read("en.json");
    const files = readdirSync(dir).filter(f => f.endsWith(".json"));
    expect(files).toHaveLength(15);
    for (const f of files) {
      const copy = read(f);
      expect(Object.keys(copy).sort(), f).toEqual(Object.keys(en).sort());
      for (const k of used) expect(copy[k], `${f} ${k}`).toBeTruthy();
      for (const k of Object.keys(en)) expect(copy[k]!.includes("{url}"), `${f} ${k}`).toBe(en[k]!.includes("{url}"));
    }
  });
});
