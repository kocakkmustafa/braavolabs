import { expect, it, vi } from "vitest";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { pairingRouter } from "../router";
import { pairingService, PairingStore } from "../service";

it.each(["issue", "enroll", "list", "revoke"])("requires authority for POST /%s and disables caching", async op => {
  const authorize = vi.fn(async () => null);
  const router = pairingRouter(pairingService(protocol, {} as PairingStore), authorize);
  const layer = router.stack.find(l => l.route?.path === "/" + op);
  const post = layer?.route?.stack.find(l => l.method === "post")?.handle as unknown as (req: unknown, res: unknown) => Promise<void>;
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
