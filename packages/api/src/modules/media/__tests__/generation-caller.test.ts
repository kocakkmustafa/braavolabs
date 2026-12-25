import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.JWT_SECRET ??= crypto.randomUUID() + crypto.randomUUID();
  process.env.ENCRYPTION_KEY ??= crypto.randomUUID().replace(/-/g, "");
  process.env.DATABASE_URL ??= "postgresql://localhost:1/none";
});
vi.mock("../../../lib/redis", () => ({ redis: { on: vi.fn(), duplicate: vi.fn() } }));

const SRC = join(__dirname, "..", "..", "..");
const index = readFileSync(join(SRC, "index.ts"), "utf8");

type Layer = { match(path: string): boolean; path?: string; handle: { stack?: Layer[] };
  route?: { path: string | string[]; methods: Record<string, boolean> } };

// The first real route that would answer, with its own path pattern.
function find(stack: Layer[], method: string, path: string): string | null {
  for (const layer of stack) {
    if (!layer.match(path)) continue;
    if (layer.route) {
      // A route with several addresses: the one that fits this path.
      const own = [layer.route.path].flat().find(p => new RegExp("^" + p.replace(/:\w+/g, "[^/]+") + "/?$", "i").test(path));
      if (layer.route.methods[method] && own) return own;
      continue;
    }
    const eaten = layer.path ?? "";
    const below = layer.handle.stack && find(layer.handle.stack, method, path.slice(eaten.length) || "/");
    if (below) return eaten + below;
  }
  return null;
}

describe("EK1-06 list of routes that ask for the calling app", () => {
  it("names only routes that exist, each once, and stands before every router", async () => {
    const { generationRoutes } = await import("../generation-caller");
    expect(new Set(generationRoutes.map(r => r.join(" "))).size).toBe(generationRoutes.length);
    expect(index.indexOf("api.use(generationCallerGate())")).toBeGreaterThan(0);
    expect(index.indexOf("api.use(generationCallerGate())")).toBeLessThan(index.search(/api\.use\("\//));

    const mounts = [...index.matchAll(/api\.use\("([^"]+)", (\w+)(\(\))?\)/g)].map(m => ({ prefix: m[1], name: m[2], call: !!m[3] }));
    const missing: string[] = [];
    for (const [method, path] of generationRoutes) {
      let found: string | null = null;
      for (const mount of mounts.filter(m => path === m.prefix || path.startsWith(m.prefix + "/"))) {
        const from = new RegExp(`import \\{[^}]*\\b${mount.name}\\b[^}]*\\} from "(\\./[^"]+)"`).exec(index);
        if (!from) continue;
        const exported = (await import(/* @vite-ignore */ join(SRC, from[1])))[mount.name];
        const router = mount.call ? exported() : exported;
        found = find(router.stack, method, path.slice(mount.prefix.length) || "/");
        if (found) { found = mount.prefix + (found === "/" ? "" : found); break; }
      }
      // Parameter names may differ; the shape may not (so "/runs/:id" is no answer for "/runs/start").
      const shape = (p: string | null) => p?.replace(/:\w+/g, ":x").replace(/\/$/, "");
      if (shape(found) !== shape(path)) missing.push(`${method} ${path} -> ${found}`);
    }
    expect(missing).toEqual([]);
  }, 120_000);

  it("lists every route that puts a run in the queue or switches a pipeline on", async () => {
    const { generationRoutes } = await import("../generation-caller");
    const exempt = [
      // A decision on an approval: saying no must never depend on a proof.
      "post /approvals/:id/decide",
      // A signed webhook has no person.
      "post /hooks/:companySlug/:event",
      // Only reads the cost limit of a plan (MAL-02); the start itself stands right after it in the file.
      "post /jobs/cost-quote",
      // Its pipelines wait for a start by hand.
      "post /starters/:id/clone",
      // Changes the limits of a schedule that is on already.
      "patch /pipelines/:id/digest",
      // Changes after how many failures a schedule stops by itself; the switch found there is the one of pause and resume below it.
      "put /pipelines/:id/schedule/failure-policy",
    ];
    const prefixes: Record<string, string> = {
      "approval/router.ts": "/approvals", "digest/digest-router.ts": "/pipelines", "jobs/router.ts": "/jobs",
      "pipeline/router.ts": "/pipelines", "pipeline/code-jobs.router.ts": "/pipelines/code-jobs",
      "run/router.ts": "/runs", "starter/starter.router.ts": "/starters", "webhook/router.ts": "/hooks",
    };
    const known = new Set([...exempt, ...generationRoutes.map(r => r.join(" "))]);
    const found: string[] = [];
    for (const file of readdirSync(join(SRC, "modules"), { recursive: true, encoding: "utf8" })) {
      if (!/router\.ts$/.test(file)) continue;
      const text = readFileSync(join(SRC, "modules", file), "utf8").replace(/\/\/.*/g, "");
      const routes = [...text.matchAll(/(\w*router)\.(get|post|patch|put|delete)\(\s*"([^"]*)"/gi)];
      routes.forEach((m, i) => {
        if (m[2] === "get" || !/enqueueRun\(|enqueueResume\(|startPipeline\(|\benabled: true/.test(text.slice(m.index, routes[i + 1]?.index))) return;
        const prefix = m[1] === "webhookTemplateRouter" ? "/webhooks" : prefixes[file] ?? file + " ";
        found.push(`${m[2]} ${prefix}${m[3] === "/" ? "" : m[3]}`);
      });
    }
    // Whoever starts or steers in another way than a plain route is known here by file.
    // The two sweepers accept nothing new: they put a run back in the queue whose start was checked already. It goes on under its own
    // limits and with what it has spent; run/owner-sweeper.ts does so three times at most.
    const starts = readdirSync(join(SRC, "modules"), { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".ts") && !file.includes("__tests__") &&
      /\b(enqueueRun|startJob|publishControlCommand)\(/.test(readFileSync(join(SRC, "modules", file), "utf8"))).sort();
    expect(starts).toEqual([
      "approval/expiry-cron.ts", "approval/router.ts", "jobs/router.ts", "pipeline/ordered-review-router.ts", "pipeline/router.ts",
      "pipeline/runner.ts", "relay/bus.ts", "relay/router.ts", "run/owner-sweeper.ts", "run/pending-sweeper.ts", "run/resume-job.ts", "run/router.ts", "telegram/router.ts", "webhook/router.ts",
    ]);
    for (const route of [...exempt, "post /pipelines", "post /runs/:id/retry"]) expect(found).toContain(route);
    expect(found.filter(route => !known.has(route))).toEqual([]);
  });
});
