/** AJS-10 c: flag, configuration and command parsing (no DB; the routes run in telegram-channel.db.test.ts). */
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { expect, it, vi } from "vitest";

vi.mock("../../lib/db", () => ({ prisma: {}, tenantTx: async () => { throw new Error("no db"); } }));
vi.mock("../auth/pairing-sessions", () => ({ bindPairingRequest: async () => false }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../middleware/auth", () => ({ authMiddleware: (_q: unknown, res: express.Response) => { res.sendStatus(401); } }));

vi.mock("../jobs/router", () => ({ startJob: async () => { throw new Error("no start"); } }));
const pairing = vi.hoisted(() => ({ port: undefined as unknown }));
vi.mock("../../lib/device-credential-store", () => ({ pairingAuthority: () => pairing.port }));

import { httpLogRedact } from "../../lib/http-log-redact";
import { telegramReply } from "./replies";
import { telegramChannelFromEnv, telegramRouter } from "./router";
import { parseCommand, SECRET_HEADER } from "./webhook";

const secret = "s".repeat(32);
const on = { TELEGRAM_CHANNEL: "true", TELEGRAM_BOT_ID: "7001", TELEGRAM_WEBHOOK_SECRET: secret, RLS_BIND_SYSTEM_SCOPE: "true" };

async function status(router: express.Router, path: string, headers: Record<string, string> = {}, body = "{}") {
  const server = express().use(express.json(), router).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    return (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body })).status;
  } finally {
    server.close();
  }
}

it("does not exist while TELEGRAM_CHANNEL is off, even with the secret", async () => {
  for (const flag of [undefined, "", "false", "1", "TRUE"]) expect(telegramChannelFromEnv({ ...on, TELEGRAM_CHANNEL: flag })).toBeNull();
  const off = telegramRouter(null);
  for (const path of ["/webhook", "/link", "/pending", "/confirm", "/decide"]) expect(await status(off, path, { [SECRET_HEADER]: secret })).toBe(404);
});

it("refuses to start when on but incomplete", () => {
  expect(telegramChannelFromEnv(on)).toEqual({ botId: "7001", secret });
  expect(telegramChannelFromEnv({ ...on, TELEGRAM_BOT_USERNAME: "" })).toEqual({ botId: "7001", secret });
  expect(telegramChannelFromEnv({ ...on, TELEGRAM_BOT_USERNAME: "synthetic_bot" })).toMatchObject({ botName: "synthetic_bot" });
  for (const bad of [{ TELEGRAM_BOT_ID: undefined }, { TELEGRAM_BOT_ID: "0" }, { TELEGRAM_WEBHOOK_SECRET: undefined },
    { TELEGRAM_WEBHOOK_SECRET: "short" }, { TELEGRAM_BOT_USERNAME: "a/b?c=ddd" }, { TELEGRAM_WEBHOOK_SECRET: "ş".repeat(40) }, { RLS_BIND_SYSTEM_SCOPE: "false" }]) {
    expect(() => telegramChannelFromEnv({ ...on, ...bad })).toThrow("Incomplete Telegram channel configuration");
  }
});

it("the webhook needs the secret, the phone routes need a login, and a failed store asks for a retry", async () => {
  const router = telegramRouter({ botId: "7001", secret, route: async () => "t" });
  expect(await status(router, "/webhook")).toBe(401);
  expect(await status(router, "/webhook", { [SECRET_HEADER]: secret })).toBe(200);
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ update_id: 1, message: { date: now, text: "/job x", chat: { id: 5, type: "private" }, from: { id: 5, is_bot: false } } });
  // Without the pairing executor no link can be proven, so nothing is taken in.
  expect(await status(router, "/webhook", { [SECRET_HEADER]: secret }, body)).toBe(200);
  pairing.port = async () => { throw new Error("no db"); };
  expect(await status(router, "/webhook", { [SECRET_HEADER]: secret }, body)).toBe(503);
  for (const path of ["/link", "/pending", "/confirm", "/decide"]) expect(await status(router, path, { [SECRET_HEADER]: secret })).toBe(401);
});

it("keeps the webhook secret out of the access log", () => {
  expect(httpLogRedact.paths).toContain(`req.headers['${SECRET_HEADER}']`);
});

it("parses the commands; everything else asks for help and stores nothing", () => {
  const approvalId = "p16_00000000-0000-0000-0000-000000000000";
  const code = "a_-".repeat(14) + "Z";
  expect(parseCommand("/job  Raporu hazırla \n")).toEqual({ operation: "CREATE_JOB", message: "Raporu hazırla" });
  for (const [name, operation] of [["/status", "STATUS"], ["/approve", "APPROVED"], ["/reject", "REJECTED"]]) {
    expect(parseCommand(`${name} ${approvalId}\n`)).toEqual({ operation, message: `${name} ${approvalId}`, approvalId });
  }
  expect(parseCommand(`/start ${code}`)).toEqual({ operation: "LINK", code });
  expect(parseCommand("/unlink")).toEqual({ operation: "UNLINK" });
  expect(parseCommand("/status")).toEqual({ operation: "LAST_JOB" });
  for (const text of ["", "/job", "/job  ", "/jobx y", " /job x", "job x", "/job a\0b", "/job \ud800", "/job " + "a".repeat(4001),
    "/status x", "/approve", "/approve x", `/status ${approvalId} x`, "/start", `/start ${code}x`, "/start a b", "/unlink x",
    "/toString"]) expect(parseCommand(text)).toEqual({ operation: "HELP" });
});

it("answers in the language Telegram names, else in English", () => {
  expect(telegramReply("linked", "tr")).not.toBe(telegramReply("linked", "en"));
  expect(telegramReply("linked", "pt-br")).not.toBe(telegramReply("linked", "en"));
  for (const odd of [undefined, null, 5, {}, "xx", "__proto__", "constructor", "x".repeat(500)]) {
    expect(telegramReply("linked", odd)).toBe(telegramReply("linked", "en"));
  }
});
