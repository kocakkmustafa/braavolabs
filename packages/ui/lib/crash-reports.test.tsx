import React from "react";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** The real SDK of the browser, with the network at the end of it replaced by a list. */
const load = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_SENTRY_DSN = "https://synthetic@crash.example.invalid/1";
  return vi.fn();
});
vi.mock("@sentry/nextjs", async () => {
  load();
  return await import("../node_modules/@sentry/nextjs/build/cjs/index.client.js" as string);
});

import { CrashReportsPanel, type CrashReportsProblem } from "../components/CrashReportsCard";
import { allowCrashReports, changeCrashReports, followCrashReports, stopCrashReports } from "./crash-reports";
import { captureAuthSession, useAppStore } from "./store";

const sent: string[] = [];
let asked = 0;
let answer: () => Response | Promise<Response>;
let change: (granted: boolean) => Response | Promise<Response>;
const says = (granted: unknown) => () => Response.json({ granted });

class SyntheticFault extends Error { override name = "SyntheticFault"; }
/** What the browser does with an error nobody caught. */
const fail = (text: string = randomUUID()) => {
  const handler = (globalThis as unknown as { onerror?: (...args: unknown[]) => void }).onerror;
  handler?.(text, "https://app.example.invalid/runs/private-id?q=private-search", 1, 2, new SyntheticFault(text));
};
const settled = () => new Promise((resolve) => setTimeout(resolve, 40));
const signIn = () => { useAppStore.getState().setAuth(randomUUID(), "tenant", randomUUID()); };

describe("crash reports of the browser", () => {
  beforeAll(() => {
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("crash.example.invalid")) { sent.push(String(init?.body)); return new Response("{}"); }
      if (String(url).endsWith("/users/me/crash-reports")) {
        if (init?.method === "POST") return change(JSON.parse(String(init.body)).granted);
        asked += 1;
        return answer();
      }
      return new Response(null, { status: 500 });
    }));
  });
  beforeEach(() => { sent.length = 0; asked = 0; answer = says(false); });
  afterEach(() => { stopCrashReports(); useAppStore.getState().clearAuth(); });

  it("without a yes the SDK is not even loaded: no session, a no, an answer in another form, no answer", async () => {
    await followCrashReports();
    expect(asked).toBe(0);
    for (const no of [says(false), says("true"), says(1), () => new Response(null, { status: 404 }), () => Promise.reject(new Error("offline"))]) {
      answer = no;
      signIn();
      await followCrashReports();
    }
    expect(asked).toBeGreaterThanOrEqual(5);
    fail();
    await settled();
    expect(load).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("with a yes one report leaves, with the kind of the error and nothing a person typed or opened", async () => {
    answer = says(true);
    signIn();
    await followCrashReports();
    fail("private-text of a person@example.invalid");
    await settled();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("SyntheticFault");
    expect(sent[0]).not.toMatch(/private-|example\.invalid\/|person@|"user"|"request"|"breadcrumbs"|"contexts"|session|"message"|"value"/);
    const [head, item] = sent[0]!.split("\n").map((line) => JSON.parse(line));
    expect(item.type).toBe("event");
    expect(head.trace ?? {}).not.toHaveProperty("transaction");
  });

  it("a yes taken back stops it at once, here and on another device", async () => {
    answer = says(true);
    signIn();
    await followCrashReports();
    answer = says(false); // taken back elsewhere: this page still believes in the yes
    fail();
    await settled();
    expect(asked).toBe(2);
    answer = says(true);
    stopCrashReports();
    fail();
    await settled();
    expect(asked).toBe(2);
    expect(sent).toEqual([]);
  });

  it("a report waiting for its answer does not leave after the yes was taken back", async () => {
    answer = says(true);
    signIn();
    await followCrashReports();
    let give = (_: Response) => undefined as void;
    answer = () => new Promise<Response>((resolve) => { give = resolve; });
    fail();
    await settled();
    stopCrashReports();
    give(Response.json({ granted: true }));
    await settled();
    expect(sent).toEqual([]);
  });

  it("the yes of one account does not speak for the next, and a late answer starts nothing", async () => {
    answer = says(true);
    signIn();
    const first = captureAuthSession();
    await followCrashReports();
    signIn();
    fail();
    await allowCrashReports(first);
    fail();
    await settled();
    expect(sent).toEqual([]);
    // Nor does it take the place of a yes the next account gave itself.
    await followCrashReports();
    await allowCrashReports(first);
    fail();
    await settled();
    expect(sent).toHaveLength(1);
    sent.length = 0;

    let give = (_: Response) => undefined as void;
    answer = () => new Promise<Response>((resolve) => { give = resolve; });
    const waiting = followCrashReports();
    await settled();
    stopCrashReports();
    give(Response.json({ granted: true }));
    await waiting;
    answer = says(true);
    fail();
    await settled();
    expect(sent).toEqual([]);
  });

  it("the switch starts them with the yes the server confirmed, and stops them before the server has answered", async () => {
    answer = says(true);
    signIn();
    const { token } = useAppStore.getState();
    change = says(false); // the server did not take the yes
    expect(await changeCrashReports(token!, true)).toBe(false);
    fail();
    await settled();
    expect(sent).toEqual([]);

    change = (granted) => Response.json({ granted });
    expect(await changeCrashReports(token!, true)).toBe(true);
    await settled();
    fail();
    await settled();
    expect(sent).toHaveLength(1);

    let give = (_: Response) => undefined as void;
    change = () => new Promise<Response>((resolve) => { give = resolve; });
    const waiting = changeCrashReports(token!, false);
    fail(); // the server still says yes
    await settled();
    give(new Response(null, { status: 400 }));
    await expect(waiting).rejects.toThrow();
    fail();
    await settled();
    expect(sent).toHaveLength(1);
  });

  it("nothing but a report leaves: no messages, no traces, no sessions", async () => {
    answer = says(true);
    signIn();
    await followCrashReports();
    const Sentry = await import("@sentry/nextjs");
    Sentry.captureMessage("private-text");
    Sentry.startSpan({ name: "private-page", forceTransaction: true }, () => undefined);
    Sentry.startSession();
    Sentry.captureSession();
    // The SDK reports a fault of its own past `beforeSend`.
    Sentry.withScope((scope) => {
      scope.addEventProcessor(() => { throw new Error("private-text"); });
      Sentry.captureException(new SyntheticFault("private-text"));
    });
    await Sentry.flush(100);
    await settled();
    expect(sent).toEqual([]);
    expect(Sentry.getClient()!.getOptions()).toMatchObject({ tracesSampleRate: 0, sendDefaultPii: false });
    for (const name of ["BrowserTracing", "Replay", "BrowserSession", "Breadcrumbs", "HttpContext", "CultureContext"]) {
      expect(Sentry.getClient()!.getIntegrationByName(name), name).toBeUndefined();
    }
  });

  it("a page that fails in a loop asks and reports a limited number of times", async () => {
    answer = says(true);
    signIn();
    await followCrashReports();
    for (let i = 0; i < 40; i += 1) { fail(); await new Promise((resolve) => setTimeout(resolve, 2)); }
    await settled();
    expect(sent.length).toBeGreaterThan(5);
    expect(sent.length).toBeLessThanOrEqual(20);
    expect(asked).toBeLessThanOrEqual(21);
  });
});

describe("the setting for crash reports", () => {
  const draw = (granted: boolean | null, busy = false, problem: CrashReportsProblem = null) => renderToStaticMarkup(
    <CrashReportsPanel granted={granted} busy={busy} problem={problem} t={(key) => key} onChange={() => undefined} />);

  it("is a switch with a name, off until a yes is known", () => {
    expect(draw(null)).toMatch(/role="switch" aria-checked="false" aria-disabled="true"/);
    expect(draw(false)).toMatch(/role="switch" aria-checked="false" aria-disabled="false"/);
    expect(draw(true)).toMatch(/role="switch" aria-checked="true" aria-disabled="false"/);
    expect(draw(true, true)).toMatch(/aria-disabled="true" aria-busy="true"/);
    expect(draw(true, false, "failed")).toMatch(/role="alert"[^>]*>failed</);
    expect(draw(false)).toMatch(/aria-labelledby="([^"]+)-title" aria-describedby="\1-note"/);
  });

  it("has every text in every language", () => {
    const dir = join(__dirname, "../messages");
    for (const file of readdirSync(dir)) {
      const texts = JSON.parse(readFileSync(join(dir, file), "utf8")).app.crashReports;
      expect(Object.keys(texts), file).toEqual(["title", "note", "unread", "failed"]);
      expect(Object.values(texts).every((text) => typeof text === "string" && text.trim()), file).toBe(true);
      expect(texts.note, file).toContain("Sentry");
    }
  });
});
