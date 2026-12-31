import { spawn } from "node:child_process";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import config from "../../playwright.config";
import { UI } from "../ports";

/**
 * A second copy of the built API with server switches that are off in the suite's main one, so a spec can switch
 * a feature on for itself only. Same throwaway database, own queues, loopback, no outside network.
 */
export interface SecondApi {
  origin: string;
  api: string;
  stop(): Promise<void>;
}

function mainApiEnv(): Record<string, string> {
  const servers = [config.webServer ?? []].flat();
  const api = servers.find((s) => s.command.endsWith("packages/api/dist/index.js"));
  if (!api?.env) throw new Error("playwright.config.ts: no API server entry");
  return api.env;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function startSecondApi(switches: Record<string, string>): Promise<SecondApi> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const root = join(__dirname, "../..");
  const child = spawn("node", ["-r", join(__dirname, "second-api-preload.cjs"), "packages/api/dist/index.js"], {
    cwd: root,
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env,
      // Database, token and encryption values: the main API's own, read from the config so they are written once.
      ...mainApiEnv(),
      API_PORT: String(port),
      API_HOST: "127.0.0.1",
      ALLOWED_ORIGINS: UI,
      OFFLINE_MODE: "true",
      TAVILY_API_KEY: "", SERPER_API_KEY: "", BRAVE_SEARCH_API_KEY: "",
      E2E_QUEUE_PREFIX: `e2e-second-${port}`,
      ...switches,
    },
  });
  let errors = "";
  child.stderr.on("data", (chunk: Buffer) => { errors = (errors + chunk.toString("utf8")).slice(-4_000); });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const stop = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  };

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    const up = await fetch(`${origin}/api/v1/health`).then((r) => r.ok).catch(() => false);
    if (up) return { origin, api: `${origin}/api/v1`, stop };
    await new Promise((r) => setTimeout(r, 500));
  }
  await stop();
  throw new Error(`second API did not start: ${errors}`);
}
