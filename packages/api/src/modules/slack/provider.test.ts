import { randomBytes, createHmac } from "node:crypto";
import { expect, test } from "vitest";
import { seal, open, signed, provider, scopes } from "./provider";

test("an installation cannot open another installation's ciphertext", () => {
  const key = randomBytes(32);
  const encrypted = seal(key, "installation-A", "synthetic");
  expect(open(key, "installation-A", encrypted)).toBe("synthetic");
  expect(() => open(key, "installation-B", encrypted)).toThrow();
  expect(() => open(randomBytes(32), "installation-A", encrypted)).toThrow();
});

test("even an authentic stale delivery is refused", () => {
  const ts = String(Math.floor(Date.now() / 1000) - 301);
  const mac = createHmac("sha256", "test").update("v0:" + ts + ":{}").digest("hex");
  expect(signed("test", ts, "v0=" + mac, Buffer.from("{}"))).toBe(false);
});

test.each([
  { app_id: "AOTHER" }, { is_enterprise_install: true }, { refresh_token: "unsupported" },
  { scope: scopes.join(",") + ",channels:history" }, { authed_user: { access_token: "unsupported" } },
])("rejects unexpected bot grant %j", async change => {
  const slack = provider({
    app: "ATEST", key: randomBytes(32), signing: "fixture", client: "fixture", secret: "fixture",
    callback: "https://example.invalid/callback",
  }, async () => Response.json({
    ok: true, app_id: "ATEST", token_type: "bot", access_token: "fixture",
    bot_user_id: "UBOT", team: { id: "TTEST", name: "Test" }, is_enterprise_install: false,
    scope: scopes.join(","), ...change,
  }));
  await expect(slack.exchange("fixture")).rejects.toThrow();
});
