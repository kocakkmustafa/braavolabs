import { afterEach, expect, it, vi } from "vitest";

const tx = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({ tenantTx: tx }));

import { currentN8nAuthority } from "../n8n-authority";

const scope = {
  tenantId: "tenant", companyId: "company", approvalId: "approval", runId: "run", runStepId: "step",
  connectionId: "conn", action: "PAUSE", targetId: "wf",
};
afterEach(() => { vi.unstubAllEnvs(); tx.mockReset(); });

it("stays OFF and never reads without the flag", async () => {
  expect(await currentN8nAuthority(scope)).toBeNull();
  vi.stubEnv("N8N_RUN_AUTHORITY", "1");
  expect(await currentN8nAuthority(scope)).toBeNull();
  expect(tx).not.toHaveBeenCalled();
});

it("refuses anything but PAUSE/RESUME and malformed ids before reading", async () => {
  vi.stubEnv("N8N_RUN_AUTHORITY", "true");
  for (const action of ["TRIGGER", "STOP", "RETRY", "pause"]) expect(await currentN8nAuthority({ ...scope, action })).toBeNull();
  expect(await currentN8nAuthority({ ...scope, runStepId: "" })).toBeNull();
  expect(await currentN8nAuthority({ ...scope, companyId: "a b" })).toBeNull();
  expect(tx).not.toHaveBeenCalled();
});

it("OTO-03: RETRY/STOP read only with EXTERNAL_RETRY_STOP ON and a well-formed execution id", async () => {
  vi.stubEnv("N8N_RUN_AUTHORITY", "true");
  vi.stubEnv("EXTERNAL_RETRY_STOP", "1");
  for (const action of ["RETRY", "STOP"]) expect(await currentN8nAuthority({ ...scope, action, targetId: "41" })).toBeNull();
  vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
  expect(await currentN8nAuthority({ ...scope, action: "RETRY", targetId: "a b" })).toBeNull();
  expect(await currentN8nAuthority({ ...scope, action: "TRIGGER", targetId: "41" })).toBeNull();
  expect(tx).not.toHaveBeenCalled();
  tx.mockResolvedValueOnce(null);
  expect(await currentN8nAuthority({ ...scope, action: "STOP", targetId: "41" })).toBeNull();
  expect(tx).toHaveBeenCalledTimes(1);
});

it("reads in one RepeatableRead snapshot and fails closed on a database error", async () => {
  vi.stubEnv("N8N_RUN_AUTHORITY", "true");
  tx.mockRejectedValueOnce(new Error("could not serialize"));
  expect(await currentN8nAuthority(scope)).toBeNull();
  expect(tx).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead" });
});
