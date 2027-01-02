import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import config from "../../playwright.config";
import { UI_PORT } from "../ports";

/** One more server of the same build, with switches that are off in the suite's own ones, so that a spec turns a feature on for itself only. */
export async function startSecondUi(switches: Record<string, string>): Promise<{ origin: string; stop(): Promise<void> }> {
  const main = [config.webServer ?? []].flat().find((s) => s.port === UI_PORT);
  if (!main?.env) throw new Error("playwright.config.ts: no UI server entry");
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const root = join(__dirname, "../.."), ui = join(root, "packages/ui");
  const standalone = !!process.env.E2E_UI_STANDALONE;
  const child = spawn("node", standalone ? [join(ui, ".next/standalone/packages/ui/server.js")] : [join(ui, "node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: standalone ? root : ui, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, ...main.env, PORT: String(port), ...switches },
  });
  let errors = "";
  child.stderr.on("data", (chunk: Buffer) => { errors = (errors + chunk.toString("utf8")).slice(-4_000); });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const stop = async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; };
  for (const end = Date.now() + 60_000; Date.now() < end && child.exitCode === null;) {
    if (await fetch(`http://127.0.0.1:${port}/robots.txt`).then((r) => r.status < 500).catch(() => false)) return { origin: `http://operator.example:${port}`, stop };
    await new Promise((r) => setTimeout(r, 300));
  }
  await stop();
  throw new Error(`second UI did not start: ${errors}`);
}
