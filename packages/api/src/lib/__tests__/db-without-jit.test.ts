import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * lib/db.ts opens its connection with PostgreSQL's JIT off, by adding `-c jit=off` to the URL's `options`. Everything else in
 * the URL has to stay byte for byte: `options` may already carry a row-security setting, and a password may hold any character.
 */

const h = vi.hoisted(() => ({
  env: { NODE_ENV: "test" } as Record<string, unknown>,
  clientOptions: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../config/env", () => ({ env: h.env }));
vi.mock("@prisma/client", () => {
  class PrismaClient {
    constructor(options: Record<string, unknown>) {
      h.clientOptions.push(options);
    }
    $extends() {
      return this;
    }
  }
  return { PrismaClient, Prisma: {} };
});

import { withoutJit } from "../db";

const BASE = "postgresql://app:pw@localhost:5432/app";
const OFF = "-c%20jit%3Doff";

describe("withoutJit", () => {
  it.each([
    ["a plain URL", BASE, `${BASE}?options=${OFF}`],
    ["a URL with a query", `${BASE}?schema=public&connection_limit=20`, `${BASE}?schema=public&connection_limit=20&options=${OFF}`],
    ["options at the end", `${BASE}?schema=public&options=-c%20app.system_scope%3Don`, `${BASE}?schema=public&options=-c%20app.system_scope%3Don%20${OFF}`],
    ["options first, parameters after it", `${BASE}?options=-c%20app.system_scope%3Don&schema=public`, `${BASE}?options=-c%20app.system_scope%3Don%20${OFF}&schema=public`],
    ["options written with +", `${BASE}?options=-c+app.system_scope%3Don`, `${BASE}?options=-c+app.system_scope%3Don%20${OFF}`],
    ["empty options", `${BASE}?options=`, `${BASE}?options=%20${OFF}`],
    ["a question mark with nothing after it", `${BASE}?`, `${BASE}?options=${OFF}`],
    ["a parameter whose name only ends in options", `${BASE}?my_options=x`, `${BASE}?my_options=x&options=${OFF}`],
  ])("%s", (_name, url, expected) => {
    expect(withoutJit(url)).toBe(expected);
  });

  it.each([
    ["a plain URL", `${BASE} `, `${BASE}?options=${OFF}`],
    ["a URL with a query", `${BASE}?schema=public `, `${BASE}?schema=public&options=${OFF}`],
    ["options at the end", `${BASE}?options=-c%20TimeZone%3DUTC  `, `${BASE}?options=-c%20TimeZone%3DUTC%20${OFF}`],
    ["a line end", `${BASE}?schema=public\n`, `${BASE}?schema=public&options=${OFF}`],
  ])("drops white space at the end of %s", (_name, url, expected) => {
    expect(withoutJit(url)).toBe(expected);
  });

  it("the later setting wins: options that switch JIT on end with it off", () => {
    expect(withoutJit(`${BASE}?options=-c%20jit%3Don`)).toBe(`${BASE}?options=-c%20jit%3Don%20${OFF}`);
  });

  it("leaves a password with special characters alone, also one that looks like a parameter", () => {
    const url = "postgresql://app:p%40ss%3F%26+$&options=x@localhost:5432/app";
    expect(withoutJit(url)).toBe(`${url}?options=${OFF}`);
    expect(withoutJit(`${url}?schema=public`)).toBe(`${url}?schema=public&options=${OFF}`);
  });

  it("writes spaces as %20, never as +, and decodes to what the server reads", () => {
    const out = withoutJit(`${BASE}?options=-c%20app.rls_fail_closed%3Don`);
    expect(out).not.toContain("+");
    expect(new URL(out).searchParams.getAll("options")).toEqual(["-c app.rls_fail_closed=on -c jit=off"]);
  });
});

describe("the application's client", () => {
  beforeEach(() => {
    vi.resetModules();
    h.clientOptions.length = 0;
    delete (globalThis as { basePrisma?: unknown }).basePrisma;
    delete (globalThis as { basePrismaUrl?: unknown }).basePrismaUrl;
    delete h.env.DATABASE_URL;
  });

  it("connects with JIT off", async () => {
    h.env.DATABASE_URL = `${BASE}?schema=public`;
    await import("../db");
    expect(h.clientOptions).toHaveLength(1);
    expect(h.clientOptions[0].datasourceUrl).toBe(`${BASE}?schema=public&options=${OFF}`);
  });

  it("connects with an address that ends in a space", async () => {
    h.env.DATABASE_URL = `${BASE}?schema=public `;
    await import("../db");
    expect(h.clientOptions[0].datasourceUrl).toBe(`${BASE}?schema=public&options=${OFF}`);
  });

  it("leaves the URL to Prisma when the environment names none", async () => {
    await import("../db");
    expect(h.clientOptions).toHaveLength(1);
    expect(h.clientOptions[0].datasourceUrl).toBeUndefined();
  });

  it("a reload with the same URL keeps the client; another URL gets a client of its own", async () => {
    h.env.DATABASE_URL = `${BASE}?schema=public`;
    await import("../db");
    vi.resetModules();
    await import("../db");
    expect(h.clientOptions).toHaveLength(1);

    h.env.DATABASE_URL = `${BASE}?schema=public&options=-c%20TimeZone%3DUTC`;
    vi.resetModules();
    await import("../db");
    expect(h.clientOptions).toHaveLength(2);
    expect(h.clientOptions[1].datasourceUrl).toBe(`${BASE}?schema=public&options=-c%20TimeZone%3DUTC%20${OFF}`);
  });

  it("takes a client that was put there before the module loaded", async () => {
    h.env.DATABASE_URL = `${BASE}?schema=public`;
    const put = { $extends: () => "the client that was put there" };
    (globalThis as { basePrisma?: unknown }).basePrisma = put;
    const { prisma } = await import("../db");
    expect(prisma).toBe("the client that was put there");
    expect(h.clientOptions).toHaveLength(0);
  });
});
