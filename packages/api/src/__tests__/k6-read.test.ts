import { describe, expect, it } from "vitest";
import { readPlan, checkSessions, reads, validRead } from "../../load/read-contract.js";

describe("BRA-017 authenticated local read plan", () => {
  it("defaults to one pass on an explicit loopback port only", () => {
    const { origin, options } = readPlan({ LOCAL_API_PORT: "4100" });
    expect(origin).toBe("http://127.0.0.1:4100");
    expect(options.maxRedirects).toBe(0);
    expect(options.scenarios.reads).toMatchObject({ executor: "per-vu-iterations", vus: 1, iterations: 1 });
    expect(options.thresholds.checks).toContain("rate==1");
    expect(options.thresholds.http_req_duration).toContain("p(95)<=500");
    for (const { name } of reads) expect(options.thresholds[`http_reqs{read:${name}}`]).toContain("count>0");
  });

  it.each(["", "0", "65536", " 1234", "8080@host.test", "4000/path", "4000\n"])(
    "rejects invalid local port %j", port => expect(() => readPlan({ LOCAL_API_PORT: port })).toThrow(),
  );

  it("keeps an explicit baseline and requires opt-in for the 1000-VU hold", () => {
    const env = { LOCAL_API_PORT: "4100" };
    expect(() => readPlan({ ...env, PROFILE: "unknown" })).toThrow();
    expect(() => readPlan({ ...env, PROFILE: "capacity" })).toThrow();
    expect(readPlan({ ...env, PROFILE: "baseline" }).options.scenarios.reads)
      .toMatchObject({ executor: "constant-vus", vus: 3, duration: "1m" });
    expect(readPlan({ ...env, PROFILE: "capacity", ALLOW_LOCAL_CAPACITY: "1" }).options.scenarios.reads)
      .toMatchObject({ executor: "constant-vus", vus: 1000, duration: "30m" });
  });

  it("requires one distinct nonempty local session per virtual user", () => {
    for (const sessions of [null, {}, ["a"], ["a", "a"], ["", "b"], ["a", 7], ["a", "b\nc"]]) {
      expect(() => checkSessions(sessions, 2)).toThrow();
    }
    expect(checkSessions(["a", "b"], 2)).toEqual(["a", "b"]);
  });

  it("only accepts successful JSON reads with the expected response shape", () => {
    const samples = {
      usage: { totalRuns: 0, completedRuns: 0, failedRuns: 0 },
      inbox: { runs: [], nextCursor: null },
      activity: { logs: [], total: 0 },
    };
    expect(reads.map(r => r.name)).toEqual(Object.keys(samples));
    for (const read of reads) {
      const body = samples[read.name as keyof typeof samples];
      expect(validRead(read, { status: 200, json: () => body })).toBe(true);
      for (const status of [204, 302, 401, 403, 429, 500]) {
        expect(validRead(read, { status, json: () => body })).toBe(false);
      }
      for (const value of [null, [], { error: "no" }, { runs: [] }, { logs: [] }, { totalRuns: 0 }]) {
        expect(validRead(read, { status: 200, json: () => value })).toBe(false);
      }
      expect(validRead(read, { status: 200, json: () => { throw new Error("HTML"); } })).toBe(false);
    }
  });
});
