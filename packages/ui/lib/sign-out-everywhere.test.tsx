import React from "react";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SignOutEverywherePanel, type SignOutStep } from "../components/SignOutEverywhereCard";
import { api } from "./api";
import { useAppStore } from "./store";

const nothing = () => undefined;
const draw = (step: SignOutStep) => renderToStaticMarkup(
  <SignOutEverywherePanel step={step} t={(key) => key} onAsk={nothing} onCancel={nothing} onConfirm={nothing} />);

describe("signing out on all devices", () => {
  afterEach(() => { vi.unstubAllGlobals(); useAppStore.getState().clearAuth(); });

  it("asks once more, and says when it was not confirmed", () => {
    expect(draw("idle")).toContain(">button<");
    expect(draw("idle")).not.toContain("question");
    expect(draw("asking")).toContain(">confirm<");
    expect(draw("busy")).toContain('aria-disabled="true"');
    expect(draw("failed")).toMatch(/role="alert"[^>]*>failed</);
    expect(draw("failed")).toContain(">confirm<");
  });

  it("an expired access token is renewed first, like on every other route that takes the session", async () => {
    const [old, next] = [randomUUID(), randomUUID()];
    useAppStore.getState().setAuth(old, "t", randomUUID());
    const paths: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url, "https://x.invalid").pathname.replace(/^.*\/auth\//, "");
      paths.push(path);
      if (path === "refresh") return Response.json({ token: next, refreshToken: randomUUID(), user: { id: "u" }, tenant: { id: "t" } });
      const bearer = new Headers(init.headers).get("authorization");
      return bearer === `Bearer ${next}` ? Response.json({ message: "ok" }) : Response.json({ error: "Invalid or expired token" }, { status: 401 });
    }));
    await api.signOutEverywhere(old);
    expect(paths).toEqual(["sign-out-everywhere", "refresh", "sign-out-everywhere"]);
  });

  it("has every text in every language", () => {
    const dir = join(__dirname, "../messages");
    const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8")).app.signOutEverywhere;
    const keys = Object.keys(read("en.json"));
    expect(keys).toHaveLength(8);
    for (const file of readdirSync(dir)) {
      expect(Object.keys(read(file)), file).toEqual(keys);
      expect(Object.values(read(file)).every((text) => typeof text === "string" && text.trim()), file).toBe(true);
    }
  });
});
