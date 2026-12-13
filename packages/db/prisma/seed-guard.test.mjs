// BRA-144: the seed must refuse to run against production-like targets.
import assert from "node:assert/strict";
import test from "node:test";
import { assertSeedAllowed } from "./seed-guard.mjs";

const ok = { NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@localhost:5432/dev" };

test("local development seed is allowed", () => {
  assert.doesNotThrow(() => assertSeedAllowed(ok));
  assert.doesNotThrow(() => assertSeedAllowed({ DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/x" }));
});
test("NODE_ENV=production is refused", () => {
  assert.throws(() => assertSeedAllowed({ ...ok, NODE_ENV: "production" }), /refus/i);
});
test("a remote host is refused", () => {
  assert.throws(() => assertSeedAllowed({ ...ok, DATABASE_URL: "postgresql://u:p@db.example.com:5432/app" }), /refus/i);
});
test("a database name that says prod is refused even on localhost", () => {
  assert.throws(() => assertSeedAllowed({ ...ok, DATABASE_URL: "postgresql://u:p@localhost:5432/app_prod" }), /refus/i);
});
test("a docker-network service host is allowed only when declared disposable", () => {
  const env = { ...ok, DATABASE_URL: "postgresql://u:p@postgres:5432/app" };
  assert.throws(() => assertSeedAllowed(env), /refus/i);
  assert.doesNotThrow(() => assertSeedAllowed({ ...env, SEED_DATABASE_IS_DISPOSABLE: "1" }));
});
test("the override never lifts NODE_ENV=production", () => {
  assert.throws(() => assertSeedAllowed({ ...ok, NODE_ENV: "production", SEED_DATABASE_IS_DISPOSABLE: "1" }), /refus/i);
});
test("NODE_ENV is matched case-insensitively", () => {
  for (const v of ["Production", "PRODUCTION", " production "]) {
    assert.throws(() => assertSeedAllowed({ ...ok, NODE_ENV: v }), /refus/i, v);
  }
});
test("the override never lifts a prod database name, on any host", () => {
  for (const url of ["postgresql://u:p@postgres:5432/app_prod", "postgresql://u:p@db.example.com:5432/PROD", "postgresql://u:p@localhost:5432/production"]) {
    assert.throws(() => assertSeedAllowed({ NODE_ENV: "development", DATABASE_URL: url, SEED_DATABASE_IS_DISPOSABLE: "1" }), /refus/i, url);
  }
});
test("a missing DATABASE_URL is refused", () => {
  assert.throws(() => assertSeedAllowed({ NODE_ENV: "development" }), /refus/i);
});
