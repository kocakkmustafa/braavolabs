/**
 * generate_image, generate_video and text_to_speech ask for models their providers offer, in the form these models take, at a price that covers them.
 * Stand-ins only: no request leaves. The sources of names, fields and prices are named in paid-tools.ts.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getActiveIntegration = vi.hoisted(() => vi.fn());
const keepPicture = vi.hoisted(() => vi.fn());
const keepSound = vi.hoisted(() => vi.fn());
const keptPicture = vi.hoisted(() => vi.fn());
const awaitVideo = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../integration/checker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../integration/checker")>();
  return { ...actual, getActiveIntegration: (...a: unknown[]) => getActiveIntegration(...a) };
});
vi.mock("../../media/media-assets", () => ({ MEDIA_MAX_BYTES: 10 * 1024 * 1024, keepPicture: (...a: unknown[]) => keepPicture(...a), keepSound: (...a: unknown[]) => keepSound(...a), keptPicture: (...a: unknown[]) => keptPicture(...a) }));
vi.mock("../../media/kept-video", () => ({ awaitVideo: (...a: unknown[]) => awaitVideo(...a) }));

import { runWithToolCallContext } from "../../../lib/tool-call-context";
import { PROVIDER_INFO } from "../../integration/checker";
import { isDeniedBeforeSend } from "../../../lib/egress-rules";
import { callProvider, readProviderBytes, speechForm } from "../paid-tools";
import { getTool } from "../registry";

const PICTURE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");
const SOUND = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.from("a made-up sound")]);
const FROM = "https://pictures.example.invalid/first.png";
const image = (over: Record<string, unknown> = {}) => ({ companyId: "company-a", prompt: "p", ...over });
const video = (over: Record<string, unknown> = {}) => ({ companyId: "company-a", prompt: "p", imageUrl: FROM, ...over });
const speech = (over: Record<string, unknown> = {}) => ({ companyId: "company-a", text: "merhaba", ...over });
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
  keepSound.mockReset().mockResolvedValue({ mediaId: "s1", mime: "audio/mpeg", sizeBytes: 19, expiresAt: new Date("2027-01-30T00:00:00Z") });
  keptPicture.mockReset().mockResolvedValue(PICTURE);
  awaitVideo.mockReset().mockResolvedValue({ mediaId: "v1" });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: { body: string }) => { sent.push({ url, body: JSON.parse(init.body) }); return answer(); }));
});
afterEach(() => vi.unstubAllGlobals());

describe("no ended model is asked for", () => {
  // OpenAI took dall-e-2 and dall-e-3 away on 2026-05-12, the gpt-image-1 line by 2026-12-01 and ends gpt-image-2 on 2027-02-10; Runway ended Gen-3 on 2026-07-30; ElevenLabs
  // ended its v1 speech models on 2026-07-09 and names the turbo ones as ended.
  const ENDED = /dall-e|gpt-image-1|gpt-image-2(?!\.)|chatgpt-image|gen3|gen-3|eleven_(monolingual|multilingual_v1|turbo)/i;
  it("in a request", async () => {
    await run("generate_image", image());
    await run("generate_video", video());
    await run("text_to_speech", speech());
    expect(sent.map((s) => s.body.model ?? s.body.model_id)).toEqual(["gpt-image-2.6-flare", "gen4_turbo", "eleven_multilingual_v2"]);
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
    expect(out).toMatchObject({ status: "COMPLETED", taskId: "task-1", mediaId: "v1" });
    expect(awaitVideo).toHaveBeenCalledExactlyOnceWith({ tenantId: "tenant-a", companyId: "company-a" }, "task-1");
    answer = () => Response.json({});
    expect(await run("generate_video", video())).toEqual({ status: "UNKNOWN", error: "the provider's answer named no task" });
  });
  it("starts from a kept picture of the acting company: the picture itself goes along, at the same price", async () => {
    const input = video({ imageUrl: undefined, mediaId: "m1", duration: 6 });
    expect(est("generate_video", input)).toBeCloseTo(0.3, 9);
    expect(await run("generate_video", input)).toMatchObject({ status: "COMPLETED" });
    expect(keptPicture).toHaveBeenCalledExactlyOnceWith({ tenantId: "tenant-a", companyId: "company-a" }, "m1");
    expect(sent[0].body.promptImage).toBe(`data:image/jpeg;base64,${PICTURE}`);
  });
  it("a picture that is not kept any more, or too large for the provider, is refused before anything is sent", async () => {
    for (const [found, why] of [[null, /no picture that is kept/], ["A".repeat(5_000_000), /too large/]] as const) {
      keptPicture.mockResolvedValue(found);
      const err = await run("generate_video", video({ imageUrl: undefined, mediaId: "m1" })).catch((e: unknown) => e);
      expect(String(err)).toMatch(why);
      expect(isDeniedBeforeSend(err)).toBe(true);
    }
    expect(sent).toEqual([]);
    expect(() => est("generate_video", video({ mediaId: "m1" }))).toThrow(/not both/);
    expect(() => est("generate_video", video({ imageUrl: undefined, mediaId: 7 }))).toThrow(/string/);
  });
  it("a started video that nothing would fetch is an unknown outcome, never a success", async () => {
    const unknown = { status: "UNKNOWN", error: "the video was started, but cannot be fetched", taskId: "task-1" };
    awaitVideo.mockResolvedValueOnce(null);
    expect(await run("generate_video", video())).toEqual(unknown);
    awaitVideo.mockRejectedValueOnce(new Error("database away"));
    expect(await run("generate_video", video())).toEqual(unknown);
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
    expect((tool.inputSchema as { required: string[] }).required).toEqual(["prompt", "companyId"]);
    expect(tool.description).toMatch(/Requires RUNWAY integration and a picture/);
    expect(() => est("generate_video", video({ imageUrl: "data:image/png;base64,AAAA" }))).not.toThrow();
  });
  it("a text longer than the provider takes is refused before anybody is asked", () => {
    expect(() => est("generate_video", video({ prompt: "a".repeat(1001) }))).toThrow(/longer than 1000/);
    expect(() => est("generate_video", video({ prompt: "a".repeat(1000) }))).not.toThrow();
    expect(() => est("generate_video", video({ prompt: "" }))).toThrow(/empty/);
  });
});

describe("text_to_speech", () => {
  beforeEach(() => { answer = () => new Response(SOUND, { headers: { "content-type": "audio/mpeg" } }); });

  it("asks for one MP3 in the named voice, or in one that is not about to end, and sends no other field", async () => {
    await run("text_to_speech", speech({ voiceId: "Voice_123", model_id: "eleven_v4", output_format: "wav_48000", voice_settings: { speed: 2 } }));
    expect(sent[0]).toEqual({ url: "https://api.elevenlabs.io/v1/text-to-speech/Voice_123?output_format=mp3_44100_64", body: { text: "merhaba", model_id: "eleven_multilingual_v2" } });
    await run("text_to_speech", speech());
    expect(sent[1].url).toBe("https://api.elevenlabs.io/v1/text-to-speech/OZ0L6eISlOejga3XjDFt?output_format=mp3_44100_64");
  });
  it("a text that is read out for long is asked for at half the size and gets twice the time; the price stays", async () => {
    const limit = vi.spyOn(AbortSignal, "timeout");
    for (const [text, format, ms] of [["7".repeat(5000), "mp3_22050_32", 240_000], ["a".repeat(5000), "mp3_44100_64", 120_000]] as const) {
      sent = [];
      await run("text_to_speech", speech({ text }));
      expect(sent).toEqual([{ url: `https://api.elevenlabs.io/v1/text-to-speech/OZ0L6eISlOejga3XjDFt?output_format=${format}`, body: { text, model_id: "eleven_multilingual_v2" } }]);
      expect(limit).toHaveBeenLastCalledWith(ms);
      expect(est("text_to_speech", speech({ text }))).toBeCloseTo(1.5, 9);
    }
    limit.mockRestore();
  });
  it("prose of 5,000 characters keeps the usual form in every alphabet; numbers, signs, capitals and syllable signs take the smaller one", () => {
    const form = (text: string) => speechForm(text.repeat(5000).slice(0, 5000), 10 * 1024 * 1024).format;
    for (const prose of ["The invoice of 12 March (No. 4711) came to 1,250.00 USD, and it was paid on time by the office in Berlin. ",
      "Bugün hava çok güzel; saat 14.30'da parka gidip biraz yürüyelim, sonra eve döneriz. ", "Сегодня хорошая погода, пойдём гулять в парк. ",
      "الطقس جميل اليوم، فلنذهب إلى الحديقة. ", "आज मौसम बहुत अच्छा है, चलो पार्क चलते हैं। "]) expect(form(prose), prose).toBe("mp3_44100_64");
    for (const long of ["1", "123456789, ", "12 ", "50% ", "€", "KVKK ", "今天天气很好", "きょうは", "오늘은"]) expect(form(long), long).toBe("mp3_22050_32");
  });
  it("the estimate is 0.30 USD per 1,000 characters of the text that is sent", () => {
    expect(est("text_to_speech", speech({ text: "a".repeat(1000) }))).toBeCloseTo(0.3, 9);
    expect(est("text_to_speech", speech({ text: "ğ".repeat(5000) }))).toBeCloseTo(1.5, 9);
  });
  it("keeps the sound for the company of the call and answers its id, never its bytes", async () => {
    const out = await run("text_to_speech", speech());
    expect(keepSound).toHaveBeenCalledExactlyOnceWith({ tenantId: "tenant-a", companyId: "company-a" }, SOUND);
    expect(out).toEqual({ status: "COMPLETED", mediaId: "s1", mime: "audio/mpeg", sizeBytes: 19, expiresAt: "2027-01-30T00:00:00.000Z" });
  });
  it("a sound that could not be kept is an unknown outcome (it is paid), never a success", async () => {
    const lost = { status: "UNKNOWN", error: "the provider answered, but no sound could be kept" };
    keepSound.mockResolvedValueOnce(null);
    expect(await run("text_to_speech", speech())).toEqual(lost);
    keepSound.mockRejectedValueOnce(new Error("store-secret-7"));
    expect(await run("text_to_speech", speech())).toEqual(lost);
  });
  it("an answer that breaks off is unknown too", async () => {
    answer = () => new Response(new ReadableStream({ pull: (c) => c.error(new Error("socket-secret-7")) }));
    expect(await run("text_to_speech", speech())).toEqual({ status: "UNKNOWN", error: "the provider's answer could not be read" });
    expect(keepSound).not.toHaveBeenCalled();
  });
  it("of a sound larger than 10 MB the first 10 MB are kept, the agent hears that it is cut, and the rest is not read", async () => {
    let read = 0;
    const cancelled = vi.fn();
    answer = () => new Response(new ReadableStream({ pull(c) { read += 1; if (read > 40) c.close(); else c.enqueue(new Uint8Array(1024 * 1024 - 1).fill(read)); }, cancel: cancelled }));
    expect(await run("text_to_speech", speech())).toMatchObject({ status: "COMPLETED", mediaId: "s1", cut: true, note: expect.stringMatching(/only its beginning is kept/i) });
    const kept = keepSound.mock.calls[0][1] as Buffer;
    expect([kept.length, kept[0], kept[kept.length - 1]]).toEqual([10 * 1024 * 1024, 1, 11]);
    expect(read).toBeLessThan(14);
    expect(cancelled).toHaveBeenCalledOnce();
  });
  it("an answer of exactly 10 MB in pieces is read whole", async () => {
    let read = 0;
    answer = () => new Response(new ReadableStream({ pull(c) { read += 1; if (read > 10) c.close(); else c.enqueue(new Uint8Array(1024 * 1024).fill(read)); } }));
    expect(await run("text_to_speech", speech())).toEqual({ status: "COMPLETED", mediaId: "s1", mime: "audio/mpeg", sizeBytes: 19, expiresAt: "2027-01-30T00:00:00.000Z" });
    const kept = keepSound.mock.calls[0][1] as Buffer;
    expect([kept.length, kept[0], kept[kept.length - 1]]).toEqual([10 * 1024 * 1024, 1, 10]);
  });
  it("the time a call may take also ends an answer that has begun and then stands still", async () => {
    vi.unstubAllGlobals();
    const server = createServer((_req, res) => { res.writeHead(200); res.write("begun"); });
    await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
    try {
      const call = await callProvider(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {}, 300);
      if (!call.ok) throw new Error("the answer had begun");
      expect(await readProviderBytes(call.response, 100)).toEqual({ ok: false, failure: { status: "UNKNOWN", error: "the provider's answer could not be read" } });
    } finally { server.closeAllConnections(); server.close(); }
  });
  it("pays for nothing when it is not known whose sound it would be", async () => {
    await expect(Promise.resolve().then(() => getTool("text_to_speech")!.handler(speech()))).rejects.toThrow();
    expect(sent).toEqual([]);
  });
});

it("a request the egress rules refuse still goes to the executor as itself", async () => {
  const { deniedBeforeSend } = await import("../../../lib/egress-rules");
  vi.stubGlobal("fetch", vi.fn(async () => { throw deniedBeforeSend(new Error("closed")); }));
  await expect(run("generate_image", image()).catch((e) => { throw Object.assign(new Error("seen"), { denied: isDeniedBeforeSend(e) }); })).rejects.toMatchObject({ denied: true });
});
