/**
 * Control-plane capability matrix — pure unit tests (no network, no DB).
 *
 * Pins the HONEST per-platform control surface: we only expose buttons the
 * platform's API can actually back. If someone later claims a capability an
 * adapter doesn't implement (e.g. "stop a running n8n execution"), these fail.
 */
import { afterEach, describe, it, expect, vi } from "vitest";
import { n8nAdapter } from "../adapters/n8n";
import { makeAdapter } from "../adapters/make";
import { genericAdapter } from "../adapters/generic";

describe("control-plane capabilities (honest matrix)", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("n8n: discover + pause/resume, NO trigger; retry/stop of one execution only with OTO-03's flag", async () => {
    expect(n8nAdapter.capabilities).toEqual({
      discover: true,
      trigger: false,
      pauseResume: true,
      stopExecution: false,
    });
    expect(typeof n8nAdapter.discoverWorkflows).toBe("function");
    expect(typeof n8nAdapter.setActive).toBe("function");
    expect(n8nAdapter.triggerWorkflow).toBeUndefined();
    // Flag OFF: the methods refuse before any request.
    const cfg = { baseUrl: "https://n8n.example.invalid", apiKey: "k" };
    await expect(n8nAdapter.stopExecution!(cfg, "1")).rejects.toThrow(/not enabled/);
    await expect(n8nAdapter.retryExecution!(cfg, "1")).rejects.toThrow(/not enabled/);
    vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
    expect(n8nAdapter.capabilities).toMatchObject({ trigger: false, stopExecution: true, retryExecution: true });
  });

  it("make: discover + trigger + pause/resume; retry/stop of one execution only with both flags", async () => {
    expect(makeAdapter.capabilities).toEqual({
      discover: true,
      trigger: true,
      pauseResume: true,
      stopExecution: false,
    });
    expect(typeof makeAdapter.triggerWorkflow).toBe("function");
    expect(typeof makeAdapter.setActive).toBe("function");
    const cfg = { baseUrl: "https://make.example.invalid", apiKey: "k", scenarioId: "1" };
    for (const flag of ["EXTERNAL_RETRY_STOP", "MAKE_RUN_AUTHORITY"]) {
      vi.unstubAllEnvs();
      vi.stubEnv(flag, "true");
      expect(makeAdapter.capabilities.stopExecution).toBe(false);
      await expect(makeAdapter.stopExecution!(cfg, "1")).rejects.toThrow(/not enabled/);
      await expect(makeAdapter.retryExecution!(cfg, "1")).rejects.toThrow(/not enabled/);
    }
    vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
    expect(makeAdapter.capabilities).toMatchObject({ stopExecution: true, retryExecution: true });
  });

  it("generic / zapier: trigger webhook only (no discover, pause or stop)", () => {
    expect(genericAdapter.capabilities).toEqual({
      discover: false,
      trigger: true,
      pauseResume: false,
      stopExecution: false,
    });
    expect(typeof genericAdapter.triggerWorkflow).toBe("function");
    expect(genericAdapter.discoverWorkflows).toBeUndefined();
    expect(genericAdapter.setActive).toBeUndefined();
  });

  it("every adapter declares a capability for every control verb (no undefined holes)", () => {
    // Retry/stop of one execution is live only with OTO-03's flag ON; Make also needs its pinned approval.
    vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
    vi.stubEnv("MAKE_RUN_AUTHORITY", "true");
    for (const a of [n8nAdapter, makeAdapter, genericAdapter]) {
      for (const k of ["discover", "trigger", "pauseResume", "stopExecution"] as const) {
        expect(typeof a.capabilities[k]).toBe("boolean");
      }
      // A declared capability must have its method, and vice-versa (no lies).
      expect(!!a.capabilities.discover).toBe(typeof a.discoverWorkflows === "function");
      expect(!!a.capabilities.trigger).toBe(typeof a.triggerWorkflow === "function");
      expect(!!a.capabilities.pauseResume).toBe(typeof a.setActive === "function");
      expect(!!a.capabilities.stopExecution).toBe(typeof a.stopExecution === "function");
      expect(!!a.capabilities.retryExecution).toBe(typeof a.retryExecution === "function");
    }
  });
});
