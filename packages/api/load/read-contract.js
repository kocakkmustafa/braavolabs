// Pure configuration and response contracts shared by k6 and the API tests.
export function readPlan(env) {
  const port = env.LOCAL_API_PORT;
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
    throw new Error("Set LOCAL_API_PORT to the disposable loopback API port");
  }
  const profile = env.PROFILE ?? "smoke";
  const scenarios = {
    smoke: { executor: "per-vu-iterations", vus: 1, iterations: 1, maxDuration: "1m" },
    baseline: { executor: "constant-vus", vus: 3, duration: "1m" },
    capacity: { executor: "constant-vus", vus: 1000, duration: "30m" },
  };
  if (!Object.prototype.hasOwnProperty.call(scenarios, profile)) throw new Error("Unknown read profile");
  if (profile === "capacity" && env.ALLOW_LOCAL_CAPACITY !== "1") {
    throw new Error("Capacity profile requires ALLOW_LOCAL_CAPACITY=1 on a dedicated local runner");
  }
  const thresholds = {
    checks: ["rate==1"],
    http_req_failed: ["rate==0"],
    http_req_duration: ["p(95)<=500"],
    iterations: ["count>0"],
  };
  for (const { name } of reads) thresholds[`http_reqs{read:${name}}`] = ["count>0"];
  return {
    origin: `http://127.0.0.1:${port}`,
    options: { maxRedirects: 0, scenarios: { reads: scenarios[profile] }, thresholds },
  };
}

export function checkSessions(sessions, count) {
  if (!Array.isArray(sessions) || sessions.length !== count
    || sessions.some(token => typeof token !== "string" || !token || /\s/.test(token))
    || new Set(sessions).size !== count) {
    throw new Error("Supply one distinct disposable access token per VU");
  }
  return sessions;
}

const count = value => Number.isSafeInteger(value) && value >= 0;
export const reads = [
  { name: "usage", path: "/dashboard/usage",
    matches: data => count(data.totalRuns) && count(data.completedRuns) && count(data.failedRuns) },
  { name: "inbox", path: "/runs?limit=10",
    matches: data => Array.isArray(data.runs) && (data.nextCursor === null || typeof data.nextCursor === "string") },
  { name: "activity", path: "/dashboard/activity?limit=10",
    matches: data => Array.isArray(data.logs) && count(data.total) },
];

export function validRead(read, response) {
  if (response.status !== 200) return false;
  try {
    const data = response.json();
    return data !== null && typeof data === "object" && read.matches(data);
  } catch {
    return false;
  }
}
