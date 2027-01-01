/**
 * The time a provider call may take holds until its answer is read, with the egress rules on and off. The real fetch of the runtime
 * sends to a server of this test, whatever address is asked; memory is collected while the answer stands still.
 */
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { guardFetch } from "../../../lib/egress-guard";
import { callProvider, readProviderBytes, readProviderJson } from "../paid-tools";

const DISPATCHER = Symbol.for("undici.globalDispatcher.1");
const holder = globalThis as unknown as Record<symbol, { close(): Promise<void>; constructor: new (o: object) => { destroy(): Promise<void> } } | undefined>;
const SPEECH = "https://api.elevenlabs.io/v1/text-to-speech/voice?output_format=mp3_44100_64";
const real = globalThis.fetch;
let server: Server;
let local: { destroy(): Promise<void> };
let before: (typeof holder)[symbol];
let collect: NodeJS.Timeout;

beforeAll(async () => {
  server = createServer((_req, res) => { res.writeHead(200); res.write("{"); });
  await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
  const { port } = server.address() as AddressInfo;
  await (await real(`data:,`)).text();
  before = holder[DISPATCHER];
  local = new before!.constructor({ connect: (_to: unknown, done: (err: Error | null, socket?: unknown) => void) => {
    const socket = connect(port, "127.0.0.1", () => done(null, socket));
    socket.on("error", done);
  } });
  holder[DISPATCHER] = local as never;
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  collect = setInterval(gc, 20);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
afterAll(async () => {
  clearInterval(collect);
  holder[DISPATCHER] = before;
  await local?.destroy();
  server?.closeAllConnections();
  server?.close();
});

describe.each(["true", "false"])("EGRESS_RULES_ENFORCE=%s", (on) => {
  it.each([
    ["bytes", (r: Response) => readProviderBytes(r, 100)],
    ["JSON", (r: Response) => readProviderJson(r)],
  ] as const)("an answer of %s that begins and then stands still ends as unknown", async (_what, read) => {
    vi.stubEnv("EGRESS_RULES_ENFORCE", on);
    vi.stubGlobal("fetch", guardFetch(real));
    const call = await callProvider(SPEECH, { method: "POST", body: "{}" }, 300);
    if (!call.ok) throw new Error("the answer had begun");
    expect(await read(call.response)).toEqual({ ok: false, failure: { status: "UNKNOWN", error: "the provider's answer could not be read" } });
  });
});
