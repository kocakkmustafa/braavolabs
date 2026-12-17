import { expect, it, vi } from "vitest";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { pairingRouter } from "../router";
import { pairingService, PairingStore } from "../service";

vi.mock("../../../middleware/auth", () => ({ authMiddleware: vi.fn() }));

it.each(["issue", "enroll", "list", "revoke"])("requires authority for POST /%s and disables caching", async op => {
  const authorize = vi.fn(async () => null);
  const router = pairingRouter(pairingService(protocol, {} as PairingStore), authorize);
  const layer = router.stack.find(l => l.route?.path === "/" + op);
  expect(layer?.route?.stack).toHaveLength(2);
  const post = layer?.route?.stack[1].handle as unknown as (req: unknown, res: unknown) => Promise<void>;
  const res = { set: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
  const req = { body: {} };
  await post(req, res);
  expect(authorize).toHaveBeenCalledWith(req, op);
  expect(res.set).toHaveBeenCalledWith("Cache-Control", "no-store");
  expect(res.status).toHaveBeenCalledWith(403);
  authorize.mockRejectedValueOnce(Error("private"));
  await post(req, res);
  expect(res.status).toHaveBeenLastCalledWith(503);
  expect(res.json).toHaveBeenLastCalledWith({ error: "unavailable" });
});

it("rejects a delegated scope inconsistent with middleware identity", async () => {
  const scope = { tenantId: "t", userId: "u", sessionId: "s" };
  const list = vi.fn(async () => []);
  const router = pairingRouter(pairingService(protocol, { list } as unknown as PairingStore), async () => scope);
  const post = router.stack.find(l => l.route?.path === "/list")?.route?.stack[1].handle as unknown as
    (req: unknown, res: unknown) => Promise<void>;
  const res = { set: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
  await post({ auth: { ...scope, tenantId: "other" }, body: {} }, res);
  expect(res.status).toHaveBeenCalledWith(403);
  expect(list).not.toHaveBeenCalled();
  await post({ auth: scope, body: {} }, res);
  expect(res.status).toHaveBeenLastCalledWith(200);
  expect(list).toHaveBeenCalledWith(scope);
});
