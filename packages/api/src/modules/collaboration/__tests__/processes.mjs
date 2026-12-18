// From packages/api: node src/modules/collaboration/__tests__/processes.mjs
import assert from "node:assert/strict";
import { spawn, fork } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const redis = spawn("redis-server", ["--bind", "127.0.0.1", "--port", String(port), "--save", "", "--appendonly", "no", "--dir", "/tmp", "--dbfilename", "ekp-" + crypto.randomUUID() + ".rdb"]);
const children = [redis];
const abort = new AbortController();
const watchdog = setTimeout(() => abort.abort(), 115000);
try {
  await new Promise((resolve, reject) => {
    redis.once("exit", () => reject(new Error("Redis unavailable")));
    redis.stdout.on("data", chunk => { if (chunk.toString().includes("Ready to accept connections")) resolve(); });
  });
  async function start() {
    const child = fork(new URL("./node.cjs", import.meta.url), [], {
      execArgv: ["--require", "tsx/cjs"],
      env: { ...process.env, REDIS_URL: "redis://127.0.0.1:" + port },
    });
    children.push(child);
    const [address] = await Promise.race([once(child, "message"), once(child, "exit").then(() => { throw Error("API exited"); })]);
    return async (user, op = "", body = {}, tenant = "one") => {
      const response = await fetch("http://127.0.0.1:" + address + "/api/v1/collaboration" + (op.startsWith("/rooms/") || op.startsWith("/presence/") ? op : "/rooms/settings:global" + op), {
        headers: { user, tenant, "Content-Type": "application/json" }, signal: abort.signal,
        ...(op && op !== "/events" && op !== "/rooms/company%3Aco" ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      if (op === "/events") return response.body.getReader();
      if (response.status === 409) return 409;
      assert.equal(response.status, 200);
      return response.json();
    };
  }
  const [a, b] = await Promise.all([start(), start()]);
  const reader = await a("x", "/events");
  let data = "";
  async function event(pattern) {
    while (!data.includes(pattern)) {
      const { done, value } = await reader.read();
      assert(!done);
      data += Buffer.from(value).toString();
    }
    data = data.slice(data.indexOf(pattern) + pattern.length);
  }
  await event("snapshot");
  await Promise.all([a("x", "/join"), b("y", "/join"), b("z", "/join")]);
  await event('"userId":"y"');
  assert.equal((await a("x", "", {}, "other")).control, null);
  const { participants, control } = await b("x");
  assert.equal(participants.length, 3);
  const run = (api, user, action, expectedRevision, targetUserId) =>
    api(user, "/control", { action, expectedRevision, targetUserId });
  const race = async (...requests) => {
    const results = await Promise.all(requests);
    assert.equal(results.filter(x => x === 409).length, 1);
    return results.find(x => x !== 409).control;
  };
  const first = await race(run(a, "x", "claim", control.revision), run(b, "y", "claim", control.revision));
  const owner = first.controllerUserId;
  const other = owner === "x" ? "y" : "x";
  const moved = await race(run(a, owner, "transfer", first.revision, other), run(b, owner, "transfer", first.revision, "z"));
  await event(moved.revision);
  assert.deepEqual((await a("x")).control, moved);
  const free = await run(b, moved.controllerUserId, "release", moved.revision);
  assert.equal(free.control.controllerUserId, null);
  assert.equal(await run(a, owner, "claim", control.revision), 409);
  const next = await run(a, owner, "claim", free.control.revision);
  await b(other, "/leave");
  await b(other, "/join");
  assert.equal(await run(b, owner, "transfer", next.control.revision, other), 409);
  console.log("Cross-process membership, isolation, SSE, races, release and stale revisions passed");
  const room = "/rooms/company%3Aco";
  const join = await a(owner, room + "/join", { scoped: true });
  const command = { action: "claim", expectedRevision: join.control.revision, leaseId: join.leaseId };
  assert.equal((await b(owner, room + "/control", command)).control.controllerUserId, owner);
  await delay(60000);
  await b(owner, "/presence/heartbeat", {});
  await delay(31000);
  assert.equal((await b(owner, room)).control, null);
  assert.equal(await a(owner, "/presence/heartbeat", { roomId: "company:co", leaseId: join.leaseId }), 409);
  await b(owner, "/leave");
  await event('"reason":"timeout"');
  assert.equal((await b(owner)).control, null);
  await a(owner, "/join");
  assert.equal(await run(b, owner, "release", next.control.revision), 409);
  await reader.cancel();
  console.log("Real 90s expiry, SSE timeout and recreation passed");
} finally {
  clearTimeout(watchdog);
  abort.abort();
  for (const child of children.reverse()) child.kill();
}
