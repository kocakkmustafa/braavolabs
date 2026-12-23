import { readFileSync } from "node:fs";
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
});
