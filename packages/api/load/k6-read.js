// BRA-017. Local, authenticated GET traffic only. See docs/perf/read-baseline.md.
import { check, sleep } from "k6";
import { SharedArray } from "k6/data";
import execution from "k6/execution";
import http from "k6/http";
import { checkSessions, readPlan, reads, validRead } from "./read-contract.js";

const plan = readPlan(__ENV);
export const options = plan.options;

const sessions = new SharedArray("local sessions", () => {
  if (!__ENV.LOCAL_SESSIONS_FILE) throw new Error("Set LOCAL_SESSIONS_FILE to a temporary JSON file");
  return checkSessions(JSON.parse(open(__ENV.LOCAL_SESSIONS_FILE)), options.scenarios.reads.vus);
});
http.setResponseCallback(http.expectedStatuses(200));

export default function () {
  const session = sessions[execution.vu.idInTest - 1];
  if (!session) execution.test.abort("No local session for this virtual user");
  for (const read of reads) {
    const res = http.get(`${plan.origin}/api/v1${read.path}`, {
      headers: { Authorization: `Bearer ${session}` },
      tags: { read: read.name },
      redirects: 0,
      timeout: "5s",
    });
    const ok = check(res, { [`${read.name} returned expected JSON`]: r => validRead(read, r) });
    if (!ok) execution.test.abort(`Unexpected ${read.name} response (HTTP ${res.status})`);
    sleep(1);
  }
}
