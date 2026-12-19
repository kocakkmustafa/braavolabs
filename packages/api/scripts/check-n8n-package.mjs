// Exercise the emitted CommonJS entry points, including the outbound transport.
// Never inherit a developer's automation endpoint, credential or HTTP opt-in.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

delete process.env.EXTERNAL_ALLOW_INSECURE_HTTP;
const { n8nAdapter } = await import("../dist/modules/external/adapters/n8n.js");
const { assertPublicUrl } = await import("../dist/modules/external/adapters/types.js");

const apiKey = randomUUID();
const requests = [];
const fixture = createServer((req, res) => {
  requests.push([req.method, req.url, req.headers["x-n8n-api-key"] === apiKey]);
  res.setHeader("content-type", "application/json");
  const workflow = { id: "local", name: "Example", active: false };
  const execution = { id: "42", status: "success" };
  res.end(JSON.stringify({ data: [req.url.startsWith("/api/v1/workflows") ? workflow : execution] }));
});

fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
try {
  const baseUrl = `http://127.0.0.1:${fixture.address().port}`;
  const config = { baseUrl, apiKey, cursor: null };
  await assert.rejects(n8nAdapter.fetchExecutions(config), /Plain http/);
  await assert.rejects(n8nAdapter.discoverWorkflows(config), /Plain http/);
  assert.equal(requests.length, 0);

  process.env.EXTERNAL_ALLOW_INSECURE_HTTP = "true";
  await assert.rejects(assertPublicUrl("http://192.0.2.1"), /Plain http/);
  const { executions } = await n8nAdapter.fetchExecutions(config);
  assert.deepEqual(executions.map(run => run.externalId), ["42"]);
  const workflows = await n8nAdapter.discoverWorkflows(config);
  assert.deepEqual(workflows.map(flow => flow.id), ["local"]);
  assert.deepEqual(requests, [
    ["GET", "/api/v1/executions?limit=50&includeData=false", true],
    ["GET", "/api/v1/workflows?limit=100", true],
  ]);
} finally {
  fixture.close();
  fixture.closeAllConnections();
}
