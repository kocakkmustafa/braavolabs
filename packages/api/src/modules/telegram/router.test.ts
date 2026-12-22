/** AJS-10 c: flag, configuration and command parsing (no DB; the routes run in telegram-channel.db.test.ts). */
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { expect, it, vi } from "vitest";

vi.mock("../../lib/db", () => ({ prisma: {}, tenantTx: async () => { throw new Error("no db"); } }));
vi.mock("../auth/pairing-sessions", () => ({ bindPairingRequest: async () => false }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../middleware/auth", () => ({ authMiddleware: (_q: unknown, res: express.Response) => { res.sendStatus(401); } }));

import { httpLogRedact } from "../../lib/http-log-redact";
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
  for (const path of ["/webhook", "/pending", "/confirm"]) expect(await status(off, path, { [SECRET_HEADER]: secret })).toBe(404);
});

it("refuses to start when on but incomplete", () => {
  expect(telegramChannelFromEnv(on)).toEqual({ botId: "7001", secret });
  for (const bad of [{ TELEGRAM_BOT_ID: undefined }, { TELEGRAM_BOT_ID: "0" }, { TELEGRAM_WEBHOOK_SECRET: undefined },
    { TELEGRAM_WEBHOOK_SECRET: "short" }, { TELEGRAM_WEBHOOK_SECRET: "ş".repeat(40) }, { RLS_BIND_SYSTEM_SCOPE: "false" }]) {
    expect(() => telegramChannelFromEnv({ ...on, ...bad })).toThrow("Incomplete Telegram channel configuration");
  }
});

it("the webhook needs the secret, the phone routes need a login, and a failed store asks for a retry", async () => {
  const router = telegramRouter({ botId: "7001", secret, route: async () => "t" });
  expect(await status(router, "/webhook")).toBe(401);
  expect(await status(router, "/webhook", { [SECRET_HEADER]: secret })).toBe(200);
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ update_id: 1, message: { date: now, text: "/job x", chat: { id: 5, type: "private" }, from: { id: 5, is_bot: false } } });
  expect(await status(router, "/webhook", { [SECRET_HEADER]: secret }, body)).toBe(503);
  for (const path of ["/pending", "/confirm"]) expect(await status(router, path, { [SECRET_HEADER]: secret })).toBe(401);
});

it("keeps the webhook secret out of the access log", () => {
  expect(httpLogRedact.paths).toContain(`req.headers['${SECRET_HEADER}']`);
});

it("parses only the two commands", () => {
  const approvalId = "p16_00000000-0000-0000-0000-000000000000";
  expect(parseCommand("/job  Raporu hazırla \n")).toEqual({ operation: "CREATE_JOB", message: "Raporu hazırla" });
  expect(parseCommand(`/status ${approvalId}\n`)).toEqual({ operation: "STATUS", message: `/status ${approvalId}`, approvalId });
  for (const text of ["", "/job", "/job  ", "/jobx y", " /job x", "job x", "/job a\0b", "/job \ud800", "/job " + "a".repeat(4001),
    "/status", "/status x", `/approve ${approvalId}`, `/status ${approvalId} x`]) expect(parseCommand(text)).toBeNull();
});
