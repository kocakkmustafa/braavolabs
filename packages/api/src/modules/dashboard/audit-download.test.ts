import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import express from "express";
import { expect, it, vi } from "vitest";
import { dashboardRouter } from "./router";

const read = vi.hoisted(() => vi.fn());
vi.mock("../approval/paired-approval", () => ({ pairedAudit: read }));
vi.mock("../../middleware/auth", () => ({ authMiddleware: (req: express.Request, res: express.Response, next: express.NextFunction) =>
  req.headers.authorization ? next() : res.sendStatus(401) }));

it("reauthorizes every attachment and rejects contaminated projections without an error leak", async () => {
  const { approved } = JSON.parse(readFileSync("src/modules/device-pairing/__tests__/audit-receipt-v1.json", "utf8"));
  const server = express().use(express.json()).use("/dashboard", dashboardRouter).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/dashboard/audit/download";
    const download = (authorization = "test") => fetch(url, { method: "POST", headers: { authorization } });
    expect((await download("")).status).toBe(401);
    expect(read).not.toHaveBeenCalled();
    read.mockResolvedValueOnce(approved).mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...approved, scope: { ...approved.scope, token: "secret" } })
      .mockRejectedValueOnce(new Error("sensitive"));
    const file = await download();
    expect(file.headers.get("cache-control")).toBe("private, no-store");
    expect(file.headers.get("content-disposition")).toBe('attachment; filename="braavo-decision.json"');
    expect(await file.json()).toEqual({ protocol: "braavo.decision-download", version: 1,
      receiptRef: approved.receiptRef, decision: "APPROVED", decidedAtMs: approved.decidedAtMs });
    for (let i = 0; i < 3; i++) {
      const denied = await download();
      expect(denied.status).toBe(404);
      expect(denied.headers.has("content-disposition")).toBe(false);
      expect(await denied.json()).toEqual({ error: "Not found" });
    }
    expect(read).toHaveBeenCalledTimes(4);
  } finally { server.close(); }
});
