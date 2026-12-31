/**
 * generate_image and generate_video ask for models their providers offer, in the form these models take, at a price that covers them.
 * Stand-ins only: no request leaves. The sources of names, fields and prices are named in paid-tools.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getActiveIntegration = vi.hoisted(() => vi.fn());
const keepPicture = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../integration/checker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../integration/checker")>();
  return { ...actual, getActiveIntegration: (...a: unknown[]) => getActiveIntegration(...a) };
});
vi.mock("../../media/media-assets", () => ({ keepPicture: (...a: unknown[]) => keepPicture(...a) }));

import { runWithToolCallContext } from "../../../lib/tool-call-context";
import { PROVIDER_INFO } from "../../integration/checker";
import { isDeniedBeforeSend } from "../../../lib/egress-rules";
import { getTool } from "../registry";

const PICTURE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");
const FROM = "https://pictures.example.invalid/first.png";
const image = (over: Record<string, unknown> = {}) => ({ companyId: "company-a", prompt: "p", ...over });
const video = (over: Record<string, unknown> = {}) => ({ companyId: "company-a", prompt: "p", imageUrl: FROM, ...over });
const est = (name: string, input: unknown) => getTool(name)!.meta!.estimateCostUsd!(input);
const run = (name: string, input: unknown) =>
  runWithToolCallContext({ runId: "r", runStepId: "s", tenantId: "tenant-a", companyId: "company-a" }, async () => getTool(name)!.handler(input)) as Promise<Record<string, unknown>>;

let sent: Array<{ url: string; body: Record<string, unknown> }>;
let answer: () => Response;
beforeEach(() => {
  sent = [];
  answer = () => Response.json({ id: "task-1", data: [{ b64_json: PICTURE }] });
  getActiveIntegration.mockResolvedValue({ apiKey: "k" });
  keepPicture.mockReset().mockResolvedValue({ mediaId: "m1", mime: "image/jpeg", sizeBytes: 7, expiresAt: new Date("2027-01-30T00:00:00Z") });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: { body: string }) => { sent.push({ url, body: JSON.parse(init.body) }); return answer(); }));
});
afterEach(() => vi.unstubAllGlobals());

describe("no ended model is asked for", () => {
  // OpenAI took dall-e-2 and dall-e-3 away on 2026-05-12, the gpt-image-1 line by 2026-12-01 and ends gpt-image-2 on 2027-02-10; Runway ended Gen-3 on 2026-07-30.
  const ENDED = /dall-e|gpt-image-1|gpt-image-2(?!\.)|chatgpt-image|gen3|gen-3/i;
  it("in a request", async () => {
    await run("generate_image", image());
    await run("generate_video", video());
    expect(sent.map((s) => s.body.model)).toEqual(["gpt-image-2.6-flare", "gen4_turbo"]);
    expect(JSON.stringify(sent)).not.toMatch(ENDED);
  });
  it("in what an agent or a person reads", () => {
    for (const n of ["generate_image", "generate_video", "content_generate_image_prompt"]) expect(getTool(n)!.description, n).not.toMatch(/dall|gen-?3/i);
    expect(JSON.stringify([PROVIDER_INFO.OPENAI, PROVIDER_INFO.RUNWAY])).not.toMatch(/dall|gen-?3/i);
  });
});

describe("generate_image", () => {
  it("names the cheapest quality itself, asks for one JPEG and sends no field the model refuses", async () => {
    await run("generate_image", image({ style: "flat", quality: "max", n: 4, response_format: "url" }));
    expect(sent[0]).toEqual({ url: "https://api.openai.com/v1/images/generations",
      body: { model: "gpt-image-2.6-flare", prompt: "p. Style: flat", size: "1024x1024", quality: "low", output_format: "jpeg", n: 1 } });
  });
  it("sends one of the three standard sizes; the two older names become the nearest one", async () => {
    for (const [given, size] of [["1024x1024", "1024x1024"], ["1536x1024", "1536x1024"], ["1024x1536", "1024x1536"],
      ["1792x1024", "1536x1024"], ["1024x1792", "1024x1536"], ["3840x2160", "1024x1024"], ["constructor", "1024x1024"]] as const) {
      sent = [];
      await run("generate_image", image({ size: given }));
      expect(sent[0].body.size, given).toBe(size);
    }
    expect((getTool("generate_image")!.inputSchema as { properties: { size: { enum: string[] } } }).properties.size.enum).toEqual(["1024x1024", "1536x1024", "1024x1536"]);
  });
  it("the estimate is 0.05 for the picture and the price of every byte of the text that is sent", () => {
    expect(est("generate_image", image())).toBeCloseTo(0.05 + 1 * 0.000005, 9);
    expect(est("generate_image", image({ size: "1536x1024" }))).toBeCloseTo(est("generate_image", image()), 9);
    expect(est("generate_image", image({ prompt: "a".repeat(10_000) }))).toBeCloseTo(0.1, 9);
    expect(est("generate_image", image({ prompt: "ğ".repeat(1000), style: "ş" }))).toBeCloseTo(0.05 + (2000 + ". Style: ".length + 2) * 0.000005, 9);
  });
  it("a text longer than the provider takes, or none, is refused before anybody is asked", async () => {
    expect(() => est("generate_image", image({ prompt: "a".repeat(32_001) }))).toThrow(/longer than 32000/);
    expect(() => est("generate_image", image({ prompt: "a".repeat(31_995), style: "x" }))).toThrow(/longer than 32000/);
    expect(() => est("generate_image", image({ prompt: " " }))).toThrow(/empty/);
    await expect(run("generate_image", image({ prompt: "" }))).rejects.toThrow(/empty/);
    expect(sent).toEqual([]);
  });
  it("keeps the picture for the company of the call and answers its id, never its bytes or an address", async () => {
    const out = await run("generate_image", image());
    expect(keepPicture).toHaveBeenCalledExactlyOnceWith({ tenantId: "tenant-a", companyId: "company-a" }, PICTURE);
    expect(out).toMatchObject({ status: "COMPLETED", mediaId: "m1", mime: "image/jpeg", sizeBytes: 7, expiresAt: "2027-01-30T00:00:00.000Z" });
    expect(JSON.stringify(out)).not.toContain(PICTURE);
    expect(out).not.toHaveProperty("imageUrl");
  });
  it("a picture that is missing or could not be kept is an unknown outcome (it is paid), never a success", async () => {
    keepPicture.mockResolvedValueOnce(null);
    expect(await run("generate_image", image())).toEqual({ status: "UNKNOWN", error: "the picture was made, but could not be kept" });
    keepPicture.mockRejectedValueOnce(new Error("store-secret-7"));
    expect(await run("generate_image", image())).toEqual({ status: "UNKNOWN", error: "the picture was made, but could not be kept" });
    keepPicture.mockClear();
    for (const body of [{}, { data: [] }, { data: [{ url: "https://x.invalid/p.png" }] }, { data: [{ b64_json: 5 }] }, { data: [null] }]) {
      answer = () => Response.json(body);
      expect(await run("generate_image", image()), JSON.stringify(body)).toEqual({ status: "UNKNOWN", error: "the provider's answer held no picture" });
    }
    expect(keepPicture).not.toHaveBeenCalled();
  });
  it("pays for nothing when it is not known whose picture it would be", async () => {
    await expect(Promise.resolve(getTool("generate_image")!.handler(image()))).rejects.toThrow();
    expect(sent).toEqual([]);
  });
});

describe("generate_video", () => {
  it("starts from a picture, in the form and with the fields the model needs", async () => {
    const out = await run("generate_video", video({ duration: 6, model: "gen4.5", outputFormat: "hdr10", ratio: "9:16" }));
    expect(sent[0]).toEqual({ url: "https://api.dev.runwayml.com/v1/image_to_video",
      body: { model: "gen4_turbo", promptImage: FROM, promptText: "p", ratio: "1280:720", duration: 6 } });
    expect(out).toMatchObject({ status: "COMPLETED", taskId: "task-1" });
    answer = () => Response.json({});
    expect(await run("generate_video", video())).toEqual({ status: "UNKNOWN", error: "the provider's answer named no task" });
  });
  it("costs 0.05 per second, 2 to 10 whole seconds, 5 when none is given; sent is what was priced", async () => {
    for (const [given, seconds] of [[undefined, 5], [0, 2], [2, 2], [4.2, 5], [10, 10], [16, 10], [1000, 10]] as const) {
      sent = [];
      const input = video(given === undefined ? {} : { duration: given });
      await run("generate_video", input);
      expect(sent[0].body.duration, String(given)).toBe(seconds);
      expect(est("generate_video", input), String(given)).toBeCloseTo(seconds * 0.05, 9);
    }
  });
  it("without a picture nothing is asked, priced or sent: the only model for text alone costs more", async () => {
    for (const imageUrl of [undefined, null, "", "http://x.invalid/p.png", "file:///etc/hosts", "p.png"]) {
      const input = video({ imageUrl });
      expect(() => est("generate_video", input), String(imageUrl)).toThrow(/https/);
      await expect(run("generate_video", input), String(imageUrl)).rejects.toThrow(/https/);
    }
    expect(sent).toEqual([]);
    const tool = getTool("generate_video")!;
    expect((tool.inputSchema as { required: string[] }).required).toContain("imageUrl");
    expect(() => est("generate_video", video({ imageUrl: "data:image/png;base64,AAAA" }))).not.toThrow();
  });
  it("a text longer than the provider takes is refused before anybody is asked", () => {
    expect(() => est("generate_video", video({ prompt: "a".repeat(1001) }))).toThrow(/longer than 1000/);
    expect(() => est("generate_video", video({ prompt: "a".repeat(1000) }))).not.toThrow();
    expect(() => est("generate_video", video({ prompt: "" }))).toThrow(/empty/);
  });
});

it("a request the egress rules refuse still goes to the executor as itself", async () => {
  const { deniedBeforeSend } = await import("../../../lib/egress-rules");
  vi.stubGlobal("fetch", vi.fn(async () => { throw deniedBeforeSend(new Error("closed")); }));
  await expect(run("generate_image", image()).catch((e) => { throw Object.assign(new Error("seen"), { denied: isDeniedBeforeSend(e) }); })).rejects.toMatchObject({ denied: true });
});
