import React from "react";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectorCostPanel, type ConnectorCostPanelProps } from "../components/ConnectorCostCard";
import { api, ApiRequestError } from "./api";
import { CONNECTOR_COST_STATES, connectorCostErrorKey, connectorCostHidden, parseConnectorCost, type ConnectorCost, type ConnectorCostView } from "./connector-cost";
import { refusalSentence } from "./refusal";
import { captureAuthSession } from "./store";

const one = (over: Partial<ConnectorCost>): ConnectorCost =>
  ({ id: "c1", name: "Maps", profile: "default", accountRevision: "r1", state: "unmarked", limitUsd: null, closed: false, ...over });
const view: ConnectorCostView = { asked: false, connectors: [
  one({}), one({ id: "c2", name: "Mail", profile: "team", state: "free" }),
  one({ id: "c3", name: "Images", state: "limited", limitUsd: 12.5 }), one({ id: "c4", name: "Search", state: "billed", closed: true }),
] };
const echo = (key: string, values?: Record<string, string>) => (values ? `${key}(${Object.values(values).join()})` : key);
const nothing = () => undefined;
const draw = (over: Partial<ConnectorCostPanelProps> = {}) => renderToStaticMarkup(
  <ConnectorCostPanel view={view} t={echo} locale="en" busy={false} confirming={null} notice={null} onConfirm={nothing} onMark={nothing} {...over} />);
const row = (html: string, name: string) => html.split("<li").find(part => part.includes(`>${name}</bdi>`))!;

/** The buttons of the panel, without a browser: the element tree is walked. */
function buttons(over: Partial<ConnectorCostPanelProps>) {
  const found: { label: string; press: () => void }[] = [];
  const walk = (node: React.ReactNode): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!React.isValidElement(node)) return;
    const props = node.props as { "aria-label"?: string; onClick?: (e: unknown) => void; children?: React.ReactNode };
    if (node.type === "button") found.push({ label: props["aria-label"] ?? String(props.children), press: () => props.onClick!({ currentTarget: {} }) });
    walk(props.children);
  };
  const Probe = () => { const tree = ConnectorCostPanel({ view, t: echo, locale: "en", busy: false, confirming: null, notice: null, onConfirm: nothing, onMark: nothing, ...over }); walk(tree); return tree; };
  renderToStaticMarkup(<Probe />);
  return (label: string) => found.find(b => b.label === label)!.press();
}

describe("the card", () => {
  it("says for each connector what it may cost, and offers the mark only where it can be set", () => {
    const html = draw();
    expect(html).toContain("askedOff");
    expect(draw({ view: { ...view, asked: true } })).toContain("askedOn");
    expect(row(html, "Maps")).toMatch(/unmarked.*markNamed\(Maps\)/s);
    expect(row(html, "Mail / team")).toMatch(/free.*unmarkNamed\(Mail \/ team\)/s);
    expect(row(html, "Images")).toContain("limited($12.50)");
    expect(row(html, "Search")).toMatch(/billed.*closed/s);
    for (const name of ["Images", "Search"]) expect(row(html, name)).not.toContain("<button");
    expect(row(html, "Maps")).not.toContain("closed");
  });

  it("marks only at the second press, and takes a mark away at the first", () => {
    const onConfirm = vi.fn(), onMark = vi.fn();
    buttons({ onConfirm, onMark })("markNamed(Maps)");
    expect(onConfirm).toHaveBeenCalledWith("c1");
    expect(onMark).not.toHaveBeenCalled();
    const second = buttons({ onConfirm, onMark, confirming: "c1" });
    second("confirmNamed(Maps)");
    expect(onMark).toHaveBeenLastCalledWith(view.connectors[0], true);
    second("cancel");
    expect(onConfirm).toHaveBeenLastCalledWith(null);
    buttons({ onConfirm, onMark })("unmarkNamed(Mail / team)");
    expect(onMark).toHaveBeenLastCalledWith(view.connectors[1], false);
    onMark.mockClear();
    buttons({ onMark, confirming: "c1", busy: true })("confirmNamed(Maps)");
    expect(onMark).not.toHaveBeenCalled();
    expect(draw({ confirming: "c1" })).toMatch(/aria-describedby="([^"]+)".*/s);
    expect(row(draw({ confirming: "c1" }), "Maps")).toContain("sure");
    expect(row(draw({ confirming: "c1" }), "Mail / team")).not.toContain("sure");
  });

  it("announces what was done and what failed", () => {
    expect(draw({ notice: { kind: "alert", text: "no" } })).toMatch(/role="alert"[^>]*>no</);
    expect(draw({ notice: { kind: "status", text: "yes" } })).toMatch(/role="status"[^>]*>yes</);
  });
});

describe("requests and failures", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("an answer of another shape fails the request instead of reaching the page", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));
    await expect(api.connectorCost(captureAuthSession().token ?? "")).rejects.toThrow("Unexpected connector cost answer");
    for (const bad of [null, [], {}, { ...view, asked: undefined }, { asked: true, connectors: [null] }, { asked: true, connectors: [one({ state: "x" as never })] },
      { asked: true, connectors: [one({ limitUsd: "1" as never })] }, { asked: true, connectors: [one({ closed: undefined as never })] }]) expect(() => parseConnectorCost(bad)).toThrow();
    expect(parseConnectorCost(view)).toEqual(view);
  });

  it("calls the two routes with the version that was seen", async () => {
    const session = captureAuthSession().token ?? "";
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(view), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.connectorCost(session)).resolves.toEqual(view);
    await api.markConnectorFree(session, "c/1", { markedFree: true, accountRevision: "r1" });
    expect(fetchMock.mock.calls.map(([u, i]) => `${i?.method ?? "GET"} ${u.replace(/^.*\/marketplace/, "")} ${i?.body ?? ""}`.trim()))
      .toEqual(["GET /free-marks", 'PUT /free-marks/c%2F1 {"markedFree":true,"accountRevision":"r1"}']);
  });

  it("hides itself when switched off or not allowed, but not on a failure", () => {
    expect([404, 403, 500, 0].map(s => connectorCostHidden(new ApiRequestError(s, "x")))).toEqual([true, true, false, false]);
    expect(connectorCostErrorKey(new ApiRequestError(409, "x", "CONNECTOR_CHANGED"))).toBe("errChanged");
    expect(connectorCostErrorKey(new ApiRequestError(409, "x", "CONNECTOR_COSTS_MONEY"))).toBe("errCosts");
    expect(connectorCostErrorKey(new Error("x"))).toBeUndefined();
  });
});

describe("texts", () => {
  const dir = join(__dirname, "../messages");
  const all = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
  const holes = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();

  it("every text the card uses exists in every locale, with the same blanks", () => {
    const source = readFileSync(join(__dirname, "../components/ConnectorCostCard.tsx"), "utf8");
    const used = [...source.matchAll(/"([A-Za-z]+)"/g)].map(m => m[1]!);
    const en = all("en.json").app.connectorCost as Record<string, string>;
    for (const key of Object.keys(en)) expect([...used, ...CONNECTOR_COST_STATES, "errChanged", "errCosts"], key).toContain(key);
    const files = readdirSync(dir).filter(f => f.endsWith(".json"));
    expect(files).toHaveLength(15);
    for (const f of files) {
      const messages = all(f), copy = messages.app.connectorCost as Record<string, string>;
      expect(Object.keys(copy).sort(), f).toEqual(Object.keys(en).sort());
      for (const k of Object.keys(en)) {
        expect(holes(copy[k]!), `${f} ${k}`).toEqual(holes(en[k]!));
        if (f !== "en.json") expect(copy[k], `${f} ${k}`).not.toBe(en[k]);
      }
      const t = createTranslator({ locale: f.replace(".json", ""), messages, onError: e => { throw e; } });
      const said = refusalSentence({ code: "CONNECTOR_NOT_FREE", params: {} }, t as never, f.replace(".json", ""));
      expect(said, f).toContain(messages.surface.refusal.connectorNotFree);
    }
  });
});
