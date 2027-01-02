import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * BRV-27 (zod 3 → 4): env.ts validates the whole process env at import, so
 * a schema that parses differently stops production boot or flips a safety
 * flag silently. Pins the string→bool flags, the "" → undefined preprocess
 * fields and the coerced numbers across the zod major.
 */
const BASE = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://synthetic:synthetic@127.0.0.1:5399/synthetic",
  JWT_SECRET: "synthetic-jwt-secret-at-least-32-characters-long",
  ENCRYPTION_KEY: "synthetic-encryption-key-at-least-32-characters",
};

async function loadEnv(extra: Record<string, string> = {}) {
  vi.resetModules();
  for (const [k, v] of Object.entries({ ...BASE, ...extra })) vi.stubEnv(k, v);
  return (await import("../env")).env;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("env parse (zod 4)", () => {
  it("keeps the explicit string→bool flags: only 'true' enables, fail-closed defaults on", async () => {
    vi.stubEnv("BYPASS_BILLING", undefined as unknown as string);
    vi.stubEnv("TENANT_CONTEXT_FAIL_CLOSED", undefined as unknown as string);
    let env = await loadEnv();
    expect(env.BYPASS_BILLING).toBe(false);
    expect(env.TENANT_CONTEXT_FAIL_CLOSED).toBe(true);
    env = await loadEnv({ BYPASS_BILLING: "false", TENANT_CONTEXT_FAIL_CLOSED: "0" });
    expect(env.BYPASS_BILLING).toBe(false);
    expect(env.TENANT_CONTEXT_FAIL_CLOSED).toBe(true);
    env = await loadEnv({ BYPASS_BILLING: "true", TENANT_CONTEXT_FAIL_CLOSED: "false" });
    expect(env.BYPASS_BILLING).toBe(true);
    expect(env.TENANT_CONTEXT_FAIL_CLOSED).toBe(false);
  });

  it("accepts only true, false or empty for EGRESS_RULES_ENFORCE, so a typo cannot leave it silently off", async () => {
    expect((await loadEnv({ EGRESS_RULES_ENFORCE: "true" })).EGRESS_RULES_ENFORCE).toBe("true");
    expect((await loadEnv({ EGRESS_RULES_ENFORCE: "false" })).EGRESS_RULES_ENFORCE).toBe("false");
    expect((await loadEnv({ EGRESS_RULES_ENFORCE: "" })).EGRESS_RULES_ENFORCE).toBe("");
    for (const bad of ["1", "TRUE", "yes"]) await expect(loadEnv({ EGRESS_RULES_ENFORCE: bad })).rejects.toThrow();
  });

  it("accepts only true, false or empty for WEB_CHECKOUT; not set is off", async () => {
    expect((await loadEnv({})).WEB_CHECKOUT).toBeUndefined();
    for (const WEB_CHECKOUT of ["true", "false", ""]) expect((await loadEnv({ WEB_CHECKOUT })).WEB_CHECKOUT).toBe(WEB_CHECKOUT);
    for (const bad of ["1", "TRUE", "yes"]) await expect(loadEnv({ WEB_CHECKOUT: bad })).rejects.toThrow();
  });

  it("does not start with Team seats on and no date for purchases without a seat number (EK4-04)", async () => {
    const day = { TEAM_SINGLE_SEAT_SINCE: "2027-01-15" };
    await expect(loadEnv({ TEAM_SEATS: "true", TEAM_SINGLE_SEAT_SINCE: "" })).rejects.toThrow(/TEAM_SINGLE_SEAT_SINCE/);
    await expect(loadEnv({ TEAM_SEATS: "true", TEAM_SINGLE_SEAT_SINCE: "soon" })).rejects.toThrow();
    expect((await loadEnv({ TEAM_SEATS: "true", ...day })).TEAM_SEATS).toBe("true");
    for (const TEAM_SEATS of ["", "false"]) expect((await loadEnv({ TEAM_SEATS, TEAM_SINGLE_SEAT_SINCE: "" })).TEAM_SEATS).toBe(TEAM_SEATS);
    expect((await loadEnv({ TEAM_SEATS: "true", ...day, TEAM_SEATS_REVIEW_TENANTS: "a-1, b_2" })).TEAM_SEATS_REVIEW_TENANTS).toBe("a-1, b_2");
    for (const bad of ["a;b", "a,,b", "a b"]) await expect(loadEnv({ TEAM_SEATS_REVIEW_TENANTS: bad })).rejects.toThrow();
  });

  it("treats empty optional URLs, emails and rates as unset", async () => {
    const env = await loadEnv({
      SENTRY_DSN: "",
      GOOGLE_REDIRECT_URI: "",
      SENTRY_TRACES_SAMPLE_RATE: "",
      GOOGLE_PUBSUB_SA_EMAIL: "  ",
    });
    expect(env.SENTRY_DSN).toBeUndefined();
    expect(env.GOOGLE_REDIRECT_URI).toBeUndefined();
    expect(env.SENTRY_TRACES_SAMPLE_RATE).toBeUndefined();
    expect(env.GOOGLE_PUBSUB_SA_EMAIL).toBeUndefined();
  });

  it("coerces numbers and applies defaults", async () => {
    let env = await loadEnv();
    expect(env.API_PORT).toBe(8080);
    expect(env.GROQ_TRIAL_MODEL).toBe("openai/gpt-oss-120b");
    env = await loadEnv({ API_PORT: "5360", SENTRY_TRACES_SAMPLE_RATE: "0.2", TRUST_PROXY_HOPS: "2" });
    expect(env.API_PORT).toBe(5360);
    expect(env.SENTRY_TRACES_SAMPLE_RATE).toBe(0.2);
    expect(env.TRUST_PROXY_HOPS).toBe(2);
  });

  // BRA-300: a typo in the accepted Apple environments must stop the API at boot (through the real schema, not
  // only the helper), and the bundle id is trimmed so a stray space cannot turn every genuine event into a mismatch.
  it("Apple notification scope settings: typo stops boot, valid lists pass, bundle id is trimmed", async () => {
    for (const bad of ["Prod", "production", "Production,", "Production Sandbox", "Production,Nope"]) {
      await expect(loadEnv({ APPLE_ASN_ACCEPTED_ENVIRONMENTS: bad })).rejects.toThrow();
    }
    expect((await loadEnv({ APPLE_ASN_ACCEPTED_ENVIRONMENTS: "Production" })).APPLE_ASN_ACCEPTED_ENVIRONMENTS).toBe("Production");
    expect((await loadEnv({ APPLE_ASN_ACCEPTED_ENVIRONMENTS: "Production,Sandbox" })).APPLE_ASN_ACCEPTED_ENVIRONMENTS).toBe("Production,Sandbox");
    expect((await loadEnv({ APPLE_ASN_ACCEPTED_ENVIRONMENTS: "" })).APPLE_ASN_ACCEPTED_ENVIRONMENTS).toBe("");
    expect((await loadEnv({ APPLE_BUNDLE_ID: " com.example.app\n" })).APPLE_BUNDLE_ID).toBe("com.example.app");
    expect((await loadEnv({ APPLE_BUNDLE_ID: "   " })).APPLE_BUNDLE_ID).toBe("");
  });

  // BRA-300 (B1): the production compose file lists the API's variables one by one (no env_file), so a setting
  // that is not listed there never reaches the container. The default there is Production.
  it("the production compose file forwards APPLE_ASN_ACCEPTED_ENVIRONMENTS to the api service, default Production", () => {
    const root = join(__dirname, "../../../../..");
    const compose = readFileSync(join(root, "ENV/compose.prod.yaml"), "utf8");
    expect(compose).toMatch(/^\s+APPLE_ASN_ACCEPTED_ENVIRONMENTS: \$\{APPLE_ASN_ACCEPTED_ENVIRONMENTS:-Production\}\s*$/m);
    // the same service block that forwards APPLE_BUNDLE_ID (the api service), not another service
    const bundle = compose.indexOf("APPLE_BUNDLE_ID:");
    const scope = compose.indexOf("APPLE_ASN_ACCEPTED_ENVIRONMENTS:");
    expect(bundle).toBeGreaterThan(-1);
    expect(Math.abs(scope - bundle)).toBeLessThan(800);
    expect(readFileSync(join(root, ".env.example"), "utf8")).toMatch(/^APPLE_ASN_ACCEPTED_ENVIRONMENTS=/m);
  });

  it("still rejects a malformed URL and an out-of-range rate", async () => {
    await expect(loadEnv({ SENTRY_DSN: "not a url" })).rejects.toThrow();
    await expect(loadEnv({ SENTRY_TRACES_SAMPLE_RATE: "1.5" })).rejects.toThrow();
  });
});

it("the switch that ends the access of an unpaid plan: a mistyped value stops the boot, compose passes it to api and worker, off", async () => {
  for (const value of ["", "false", "true"]) expect((await loadEnv({ NO_PAYMENT_GRACE: value })).NO_PAYMENT_GRACE).toBe(value);
  for (const value of ["1", "TRUE"]) await expect(loadEnv({ NO_PAYMENT_GRACE: value })).rejects.toThrow();
  const root = join(__dirname, "../../../../..");
  expect(readFileSync(join(root, "ENV/compose.prod.yaml"), "utf8").split("NO_PAYMENT_GRACE: ${NO_PAYMENT_GRACE:-false}")).toHaveLength(3);
  expect(readFileSync(join(root, ".env.example"), "utf8")).toMatch(/^NO_PAYMENT_GRACE=false$/m);
});

it("BRA-298 requires explicit API opt-in and defaults off in compose", async () => {
  for (const value of ["", "1", "TRUE", "false", "true"]) {
    expect((await loadEnv({ IAP_SILENT_RESTORE_ENABLED: value })).IAP_SILENT_RESTORE_ENABLED).toBe(value === "true");
  }
  const compose = readFileSync(join(__dirname, "../../../../../ENV/compose.prod.yaml"), "utf8");
  expect(compose).toContain("IAP_SILENT_RESTORE_ENABLED: ${IAP_SILENT_RESTORE_ENABLED:-false}");
});

it("the switch for the mark as free: a mistyped value stops the boot, compose passes it to api and worker, off", async () => {
  expect((await loadEnv({})).FREE_CONNECTOR_MARK).toBeUndefined();
  for (const value of ["", "false", "true"]) expect((await loadEnv({ FREE_CONNECTOR_MARK: value })).FREE_CONNECTOR_MARK).toBe(value);
  for (const value of ["1", "0", "TRUE"]) await expect(loadEnv({ FREE_CONNECTOR_MARK: value })).rejects.toThrow();
  const root = join(__dirname, "../../../../..");
  expect(readFileSync(join(root, "ENV/compose.prod.yaml"), "utf8").match(/^ {6}FREE_CONNECTOR_MARK: \$\{FREE_CONNECTOR_MARK:-false\}$/gm)).toHaveLength(2);
  expect(readFileSync(join(root, ".env.example"), "utf8")).toMatch(/^FREE_CONNECTOR_MARK=false$/m);
});

it("the switch for words with a rejection: a mistyped value stops the boot, compose passes it to the api, off", async () => {
  expect((await loadEnv({})).ARTIFACT_REVIEW_WORDS).toBeUndefined();
  for (const value of ["", "false", "true"]) expect((await loadEnv({ ARTIFACT_REVIEW_WORDS: value })).ARTIFACT_REVIEW_WORDS).toBe(value);
  for (const value of ["1", "0", "TRUE"]) await expect(loadEnv({ ARTIFACT_REVIEW_WORDS: value })).rejects.toThrow();
});

it("the switch that compares a purchase with its account: a mistyped value stops the boot, compose passes it, off", async () => {
  for (const value of ["", "false", "true"]) expect((await loadEnv({ IAP_ACCOUNT_TOKEN_CHECK: value })).IAP_ACCOUNT_TOKEN_CHECK).toBe(value);
  for (const value of ["1", "TRUE"]) await expect(loadEnv({ IAP_ACCOUNT_TOKEN_CHECK: value })).rejects.toThrow();
  const root = join(__dirname, "../../../../..");
  expect(readFileSync(join(root, "ENV/compose.prod.yaml"), "utf8")).toContain("IAP_ACCOUNT_TOKEN_CHECK: ${IAP_ACCOUNT_TOKEN_CHECK:-false}");
  expect(readFileSync(join(root, ".env.example"), "utf8")).toMatch(/^IAP_ACCOUNT_TOKEN_CHECK=false$/m);
});

it("the switch that lets every connector call ask: a mistyped value stops the boot, compose passes it to api and worker, off", async () => {
  expect((await loadEnv({})).CONNECTOR_CALLS_ALWAYS_ASK).toBeUndefined();
  for (const value of ["", "false", "true"]) expect((await loadEnv({ CONNECTOR_CALLS_ALWAYS_ASK: value })).CONNECTOR_CALLS_ALWAYS_ASK).toBe(value);
  for (const value of ["1", "0", "TRUE", "yes"]) await expect(loadEnv({ CONNECTOR_CALLS_ALWAYS_ASK: value })).rejects.toThrow();
  const root = join(__dirname, "../../../../..");
  expect(readFileSync(join(root, "ENV/compose.prod.yaml"), "utf8").match(/^ {6}CONNECTOR_CALLS_ALWAYS_ASK: \$\{CONNECTOR_CALLS_ALWAYS_ASK:-false\}$/gm)).toHaveLength(2);
  expect(readFileSync(join(root, ".env.example"), "utf8")).toMatch(/^CONNECTOR_CALLS_ALWAYS_ASK=false$/m);
});

it("the switch of the second model: a mistyped value stops the boot, compose passes it to api and worker, off", async () => {
  expect((await loadEnv({})).SECOND_MODEL_READ).toBeUndefined();
  for (const value of ["", "false", "true"]) expect((await loadEnv({ SECOND_MODEL_READ: value })).SECOND_MODEL_READ).toBe(value);
  for (const value of ["1", "0", "TRUE", "yes"]) await expect(loadEnv({ SECOND_MODEL_READ: value })).rejects.toThrow();
  const root = join(__dirname, "../../../../..");
  expect(readFileSync(join(root, "ENV/compose.prod.yaml"), "utf8").match(/^ {6}SECOND_MODEL_READ: \$\{SECOND_MODEL_READ:-false\}$/gm)).toHaveLength(2);
  expect(readFileSync(join(root, ".env.example"), "utf8")).toMatch(/^SECOND_MODEL_READ=false$/m);
});
