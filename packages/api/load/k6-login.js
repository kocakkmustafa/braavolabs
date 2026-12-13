// k6 login load scenario (YENI-16). Run only against a local or private
// environment, never a live endpoint.
// NOTE: login is rate limited per IP (10 requests / 15 min); only meaningful
// where that limit is relaxed locally. Do not change the limit in code.
//   BASE_URL=http://localhost:4000 LOGIN_EMAIL=... LOGIN_PASSWORD=... k6 run load/k6-login.js
import http from "k6/http";
import { check } from "k6";

http.setResponseCallback(http.expectedStatuses(200, 401));

const BASE = __ENV.BASE_URL || "http://localhost:4000";

export const options = {
  scenarios: {
    login: {
      executor: "ramping-vus",
      startVUs: 1,
      stages: [
        { duration: "20s", target: 5 },
        { duration: "30s", target: 20 },
        { duration: "30s", target: 50 },
        { duration: "10s", target: 0 },
      ],
    },
  },
  thresholds: { http_req_failed: ["rate<0.05"] },
};

export default function () {
  const res = http.post(
    `${BASE}/api/v1/auth/login`,
    JSON.stringify({ email: __ENV.LOGIN_EMAIL || "loadtest@example.test", password: __ENV.LOGIN_PASSWORD || "test-password" }),
    { headers: { "Content-Type": "application/json" } },
  );
  // 401 is expected for a missing test user: the hash path still runs.
  check(res, { "handled (200/401)": (r) => r.status === 200 || r.status === 401 });
}
