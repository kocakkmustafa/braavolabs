import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { expect, it } from "vitest";

// A fresh process per case exercises real SDK registration, export and flush.
// Do not inherit developer credentials, collector settings or proxy variables.
const probe = `
const t = require("./src/lib/telemetry.ts");
const { createReadLatencyMetrics } = require("./src/middleware/readLatency.ts");
const secret = "private-canary@example.invalid";
const labels = { step: secret, runId: secret, route: secret, reason: secret,
  code: secret, mode: secret, status: secret };
(async () => {
  t.initTelemetry();
  t.initTelemetry();
  for (const [name, metric] of Object.entries(t)) {
    if (name.endsWith("Counter")) metric.add(1, labels);
    if (name.endsWith("Histogram") && metric.record) metric.record(12, labels);
  }
  t.clientErrorCounter.add(1, { status: "404", route: secret });
  t.runDurationHistogram.record(42, { status: "FAILED" });
  t.appleNotifyRejectedCounter.add(1, { reason: "internal" });
  t.appleScopeRefusedCounter.add(1, { mode: "legacy", code: "APPLE_BUNDLE_MISMATCH" });
  const res = new (require("node:events").EventEmitter)();
  res.statusCode = 200;
  res.getHeader = () => "application/json";
  createReadLatencyMetrics()({ method: "GET" }, res, () => res.emit("finish"));
  const err = new Error(secret);
  await t.withSpan(secret, labels, async span => {
    span.updateName(secret).setAttributes(labels).addEvent(secret);
    span.recordException(err);
    span.setStatus({ code: 2, message: secret });
    throw err;
  }).then(() => { throw Error("expected rejection") }, e => { if (e !== err) throw e });
  await t.shutdownTelemetry();
})();
`;

it.each([
  [undefined, true, false],
  ["false", true, false],
  ["1", true, false],
  ["true", false, false],
  ["true", true, false, " TRUE "],
  ["true", true, true],
] as const)("consent=%s endpoint=%s exports=%s", async (consent, endpoint, enabled, disabled) => {
  const posts: { path: string | undefined; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => { body += chunk; });
    req.on("end", () => {
      posts.push({ path: req.url, body });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("missing loopback port");
    const { stdout, stderr } = await promisify(execFile)(process.execPath,
      ["--require", "tsx/cjs", "-e", probe, "private-canary-command"], {
        timeout: 10000,
        env: {
          OTEL_SDK_DISABLED: disabled,
          TELEMETRY_OPT_IN: consent,
          OTEL_EXPORTER_OTLP_ENDPOINT: endpoint ? "http://127.0.0.1:" + address.port : undefined,
          OTEL_RESOURCE_ATTRIBUTES: "host.name=private-canary",
          OTEL_SERVICE_NAME: "private-canary",
          USER: "private-canary",
          HOSTNAME: "private-canary",
          npm_package_version: "private-canary",
        },
      });
    expect(stdout).toBe("");
    expect(stderr).not.toContain("private-canary");
    expect(posts.map(p => p.path).sort()).toEqual(enabled ? ["/v1/metrics", "/v1/traces"] : []);
    if (!enabled) return;
    for (const { body } of posts) {
      expect(body).not.toMatch(/private-canary|process\.|host\.|exception\.|runId|stacktrace/);
      const payload = JSON.parse(body);
      const [group] = payload.resourceMetrics ?? payload.resourceSpans;
      expect(group.resource.attributes).toEqual([{ key: "service.name", value: { stringValue: "ai-company-os-api" } }]);
      if (group.scopeSpans) {
        expect(group.scopeSpans[0].spans).toMatchObject([{ name: "operation", status: { code: 2 } }]);
      } else {
        const instruments = group.scopeMetrics[0].metrics;
        expect(instruments.map((m: { name: string }) => m.name).sort()).toEqual([
          "account_mail.failed", "governance.stops", "http.client_errors", "http.read.duration_ms", "iap.apple_notify_rejected",
          "iap.apple_scope_refused", "runs.completed", "runs.cost_usd", "runs.duration_ms",
          "runs.failed", "runs.total", "steps.duration_ms", "tool_calls.total",
        ].map(name => "aicos." + name));
        for (const label of ["404", "FAILED", "internal", "legacy", "APPLE_BUNDLE_MISMATCH"]) {
          expect(body).toContain(label);
        }
      }
    }
  } finally {
    server.close();
  }
}, 15000);
