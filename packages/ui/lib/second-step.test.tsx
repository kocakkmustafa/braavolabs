import React from "react";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SecondStepPanel, type SecondStepView } from "../components/SecondStepCard";
import { SecondStepForm } from "../components/SecondStepForm";
import { apiFetch } from "./api";
import { closedAccountPass } from "./closed-account";
import { secondStepApi, secondStepErrorKey, secondStepHandle, type SecondStepState } from "./second-step";
import { useAppStore } from "./store";

const dir = join(__dirname, "../messages");
const messages = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
const en = messages("en.json");
const text = en.auth.secondStep as Record<string, string>;
const nothing = () => undefined;
const draw = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const on: SecondStepState = { on: true, recoveryCodesLeft: 9, password: true, codeNeeded: true };
const off: SecondStepState = { ...on, on: false, recoveryCodesLeft: 0, codeNeeded: false };
const panel = (state: SecondStepState, view: SecondStepView, error: string | null = null) =>
  draw(<SecondStepPanel state={state} view={view} busy={false} error={error} onView={nothing} onSend={nothing} />);

const refusal = async (status: number, body: object) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })));
  return await apiFetch("/auth/login", { method: "POST", body: "{}" }).then(() => null, (error: unknown) => error);
};

describe("the second step of a sign-in", () => {
  afterEach(() => { vi.unstubAllGlobals(); useAppStore.getState().clearAuth(); });

  it("only the refusal that asks for it carries a handle, and it is no session", async () => {
    const handle = randomUUID();
    const asked = await refusal(403, { error: "x", code: "SECOND_STEP_REQUIRED", details: { secondStepHandle: handle } });
    expect(secondStepHandle(asked)).toBe(handle);
    expect(closedAccountPass(asked)).toBeNull();
    expect(useAppStore.getState().token).toBeNull();
    expect(secondStepHandle(await refusal(403, { error: "x", code: "SECOND_STEP_REQUIRED" }))).toBeNull();
    expect(secondStepHandle(await refusal(403, { error: "x", code: "ACCOUNT_CLOSED", details: { secondStepHandle: handle } }))).toBeNull();
    expect(secondStepHandle(await refusal(401, { error: "x" }))).toBeNull();
  });

  it("every refusal has a text of its own, never the words of the server", async () => {
    const key = async (status: number, code?: string) => secondStepErrorKey(await refusal(status, { error: "raw words", code }));
    expect(await key(400, "SECOND_STEP_WRONG")).toBe("wrong");
    expect(await key(400, "SECOND_STEP_EXPIRED")).toBe("expired");
    expect(await key(429, "SECOND_STEP_TOO_MANY")).toBe("tooMany");
    expect(await key(429)).toBe("tooMany");
    expect(await key(503)).toBe("unavailable");
    expect(await key(403, "SECOND_STEP_PROOF")).toBe("wrongPassword");
    expect(await key(403, "FRESH_SIGN_IN_NEEDED")).toBe("freshSignIn");
    expect(await key(409, "VERIFY_EMAIL_FIRST")).toBe("verifyEmail");
    expect(await key(409, "SECOND_STEP_SETUP_EXPIRED")).toBe("setupExpired");
    expect(await key(409, "SECOND_STEP_ON")).toBe("changed");
    expect(await key(409, "SECOND_STEP_OFF")).toBe("changed");
    expect(await key(400)).toBe("failed");
    expect(secondStepErrorKey(new Error("offline"))).toBe("failed");
  });

  it("the handle and the code go out without a session; the settings take it, and renew an old one first", async () => {
    const [old, next] = [randomUUID(), randomUUID()];
    const sent: Array<[string, string | null, unknown]> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url, "https://x.invalid").pathname.replace(/^.*\/auth\//, "");
      const bearer = new Headers(init.headers).get("authorization");
      sent.push([path, bearer, init.body ? JSON.parse(String(init.body)) : null]);
      if (path === "refresh") return Response.json({ token: next, refreshToken: randomUUID(), user: { id: "u" }, tenant: { id: "t" } });
      if (path === "second-step") return Response.json({ token: "t" });
      return bearer === `Bearer ${next}` ? Response.json({ recoveryCodes: [] }) : Response.json({ error: "x" }, { status: 401 });
    }));
    await secondStepApi.pass("handle", "123456");
    expect(sent).toEqual([["second-step", null, { handle: "handle", code: "123456" }]]);
    for (const [path, call, body] of [
      ["second-step/setup", (t: string) => secondStepApi.setUp(t), {}],
      ["second-step/confirm", (t: string) => secondStepApi.confirm(t, "1"), { code: "1" }],
      ["second-step/recovery-codes", (t: string) => secondStepApi.renew(t, "1"), { code: "1" }],
      ["second-step/off", (t: string) => secondStepApi.off(t), {}],
    ] as const) {
      sent.length = 0;
      useAppStore.getState().setAuth(old, "t", randomUUID());
      await call(old);
      expect(sent.map(([p, bearer]) => [p, bearer])).toEqual([[path, `Bearer ${old}`], ["refresh", null], [path, `Bearer ${next}`]]);
      expect(sent[2][2]).toEqual(body);
    }
  });

  it("a server that does not offer it gives nothing to show", async () => {
    const token = randomUUID();
    useAppStore.getState().setAuth(token, "t", randomUUID());
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ signOutEverywhere: true })));
    expect(await secondStepApi.state(token)).toBeNull();
  });

  it("the form asks for the code of the app, offers a recovery code and the way back", () => {
    const html = draw(<SecondStepForm handle="h" onSignedIn={nothing} onClosed={nothing} onBack={nothing} />);
    expect(html).toMatch(/<input[^>]*autoComplete="one-time-code"/i);
    expect(html).toMatch(/<input[^>]*inputMode="numeric"/i);
    for (const key of ["title", "codeHint", "codeLabel", "submit", "useRecovery", "back"]) expect(html).toContain(text[key]);
  });
});

describe("the second step in the settings", () => {
  it("says how it stands and offers what fits", () => {
    expect(panel(off, { at: "idle" })).toContain(text.isOff);
    expect(panel(off, { at: "idle" })).toContain(`>${text.turnOn}<`);
    expect(panel(on, { at: "idle" })).toContain("Recovery codes left: 9.");
    expect(panel(on, { at: "idle" })).toContain(`>${text.turnOff}<`);
    expect(panel(on, { at: "idle" })).not.toContain(text.fewCodes);
    expect(panel({ ...on, recoveryCodesLeft: 2 }, { at: "idle" })).toContain(text.fewCodes);
  });

  it("shows the key as an image, as text and as a link, and asks for the first code", () => {
    const [a, b] = randomUUID().split("-").slice(1);
    const link = `otpauth://totp/x?y=${a}${b}`;
    const html = panel(off, { at: "key", key: a + b, link });
    expect(html).toContain(`>${a} ${b}<`);
    expect(html).toContain(`href="${link}"`);
    expect(html).toMatch(new RegExp(`<svg role="img" aria-label="${text.qr}"`));
    expect(html).toContain(text.firstCode);
    // Nobody else learns the key: no image of a service.
    expect(html).not.toContain("<img");
  });

  it("shows the recovery codes once, with the ways to keep them", () => {
    const html = panel(on, { at: "codes", codes: ["aaaa-bbbb", "cccc-dddd"] });
    for (const part of ["aaaa-bbbb", "cccc-dddd", text.copy, text.download, text.saved, text.codesNote]) expect(html).toContain(part);
    expect(panel(on, { at: "idle" })).not.toContain("aaaa-bbbb");
  });

  it("switching off asks for a code, except after a sign-in with a recovery code", () => {
    expect(panel(on, { at: "off" })).toMatch(/autoComplete="one-time-code"/i);
    expect(panel({ ...on, codeNeeded: false }, { at: "off" })).not.toContain("<input");
  });

  it("a refusal is said beside the field", () => {
    for (const view of [{ at: "password" }, { at: "renew" }, { at: "off" }, { at: "idle" }] as SecondStepView[])
      expect(panel(on, view, "tooMany"), view.at).toMatch(/role="alert"[^>]*>Too many tries/);
  });

  it("has every text in every language", () => {
    const keys = Object.keys(text);
    expect(keys).toHaveLength(44);
    for (const file of readdirSync(dir)) {
      const own = messages(file).auth.secondStep as Record<string, string>;
      expect(Object.keys(own), file).toEqual(keys);
      expect(Object.values(own).every((value) => typeof value === "string" && value.trim()), file).toBe(true);
      expect(own.isOn, file).toContain("{count}");
      if (file !== "en.json") expect(keys.filter((key) => own[key] === text[key]), file).toEqual([]);
    }
  });
});
