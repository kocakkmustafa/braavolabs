import { describe, expect, it } from "vitest";
import { createLocalResourceMeter } from "../hosted-resources";

const limits = { cpuMicros: 5, storedBytes: 4, notificationAttempts: 2 };
const sample = { user: 2, system: 1 };

describe("isolated hosted resource measurements", () => {
  it("measures without limits and isolates tenants and snapshots", () => {
    const a = createLocalResourceMeter();
    const b = createLocalResourceMeter();
    a.recordCpu(sample);
    a.recordAttempt();
    a.put("a", "ç");
    expect(a.report()).toEqual({
      usage: { cpuMicros: 3, storedBytes: 2, notificationAttempts: 1 },
      exceeded: [],
    });
    const snapshot = a.report();
    snapshot.usage.cpuMicros = 0;
    expect(a.report().usage.cpuMicros).toBe(3);
    expect(b.report().usage).toEqual({ cpuMicros: 0, storedBytes: 0, notificationAttempts: 0 });
  });

  it("checks inclusive synthetic boundaries and retains actual overages", () => {
    const config = { ...limits };
    const meter = createLocalResourceMeter(config);
    config.cpuMicros = 100;
    meter.recordCpu(sample);
    meter.recordCpu({ user: 2, system: 0 });
    meter.put("one", "🚀");
    meter.recordAttempt();
    meter.recordAttempt();
    expect(meter.report()).toEqual({ usage: limits, exceeded: [] });
    meter.recordCpu({ user: 0, system: 1 });
    expect(meter.report().exceeded).toEqual(["cpuMicros"]);
    meter.recordAttempt();
    meter.put("two", Buffer.from([0]));
    expect(meter.report()).toEqual({
      usage: { cpuMicros: 6, storedBytes: 5, notificationAttempts: 3 },
      exceeded: Object.keys(limits),
    });
    meter.put("one", "a");
    meter.remove("two");
    meter.remove("two");
    expect(meter.report().usage.storedBytes).toBe(1);
    expect(meter.report().exceeded).toEqual(["cpuMicros", "notificationAttempts"]);
  });

  it("supports partial and zero limits", () => {
    const meter = createLocalResourceMeter({ notificationAttempts: 0 });
    meter.recordCpu(sample);
    meter.recordAttempt();
    expect(meter.report().exceeded).toEqual(["notificationAttempts"]);
  });

  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null])(
    "rejects invalid configuration and measurements (%s)",
    (bad) => {
      expect(() => createLocalResourceMeter({ storedBytes: bad })).toThrow();
      const meter = createLocalResourceMeter();
      expect(() => meter.recordCpu({ user: bad, system: 1 })).toThrow();
      expect(meter.report().usage.cpuMicros).toBe(0);
    },
  );

  it("rejects unrelated quotas and unsafe accumulation", () => {
    for (const key of ["tasks", "agents", "tokens", "price"]) {
      expect(() => createLocalResourceMeter({ [key]: 1 })).toThrow();
    }
    const meter = createLocalResourceMeter();
    meter.recordCpu({ user: Number.MAX_SAFE_INTEGER, system: 0 });
    expect(() => meter.recordCpu(sample)).toThrow();
    expect(meter.report().usage.cpuMicros).toBe(Number.MAX_SAFE_INTEGER);
  });
});
