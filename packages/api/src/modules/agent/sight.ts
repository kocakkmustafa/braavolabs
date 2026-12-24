// BIL-02, docs/computer-look.md: the one picture of the owner's app that the next model request may carry.
// It lives here, beside the loop, and never in the loop's messages: those are saved at every turn boundary.
import { modelTextMaskingEnabled } from "../../lib/personal-data";
import type { AIClientConfig, ChatMessage } from "../../services/ai-client";

export const lookTool = "computer_look";
/** First version: only this company, and only at its own address. Not while personal data is masked in what a model
 * reads (EK1-06, MODEL_TEXT_MASKING): that covers text, never a picture. */
export const sightProvider = "ANTHROPIC";
export const canCarryPicture = (config: Pick<AIClientConfig, "provider"> | null) =>
  config?.provider === sightProvider && !process.env.ANTHROPIC_BASE_URL?.trim() && !modelTextMaskingEnabled();

/** `app`, `window` and `computerId`: what it shows, as it was asked for, and the computer that answered. Asked about right before the send. */
export type PictureFacts = { number: number; width: number; height: number; pngSha256: string; app: string; window: string | null; computerId: string | null };
/** Said only by the request that really holds the bytes; the stored answer of the look does not say it. */
export const attachedWords = "The picture is attached to this answer, for this one request.";
/** Whatever writes this as JSON (a checkpoint, a log, the binding of a paid call) gets the facts, never the bytes. */
export class Picture {
  #png: Buffer | null;
  constructor(readonly facts: Readonly<PictureFacts>, png: Buffer) { this.#png = png; }
  /** null once it was taken back. */
  base64(): string | null { return this.#png?.toString("base64") ?? null; }
  drop() { this.#png = null; }
  /** What the model reads instead when the bytes went away after the request was built. */
  goneWords() { return `Picture ${this.facts.number} was taken back before it was sent. You have not seen it.`; }
  /** With the words the request adds, so that its measured size covers them. */
  toJSON() { return { sha256: this.facts.pngSha256, width: this.facts.width, height: this.facts.height, words: attachedWords }; }
}

export class Sight {
  #picture: Picture | null = null;
  #sent = false;
  #to: Pick<AIClientConfig, "provider"> | null = null;
  /** The model answered a request that carried a picture, and no action has used that up. */
  unused = false;
  /** Looks since the last action. */
  looks = 0;
  /** `allowed`: may this picture still go out? Asked right before every send. */
  constructor(private readonly allowed: (picture: Readonly<PictureFacts>) => Promise<boolean>) {}

  /** A new loop has seen nothing. */
  begin() { this.drop(); this.unused = false; this.looks = 0; }
  hold(picture: Picture) { this.drop(); this.#picture = picture; }
  drop() { this.#picture?.drop(); this.#picture = null; this.#sent = false; }
  /** Whether the provider of the running loop could be shown a picture. */
  sees() { return canCarryPicture(this.#to); }

  /** The messages of one request: a copy with the picture at the answer of its look, or the messages as they are. */
  project(messages: ChatMessage[], config: Pick<AIClientConfig, "provider">): ChatMessage[] {
    this.#to = config;
    const picture = this.#picture;
    const at = picture && canCarryPicture(config) ? answerOf(messages, picture.facts.number) : -1;
    if (at < 0) this.drop();
    else this.#sent = true;
    const past = pastLooks(messages, at);
    if (at < 0 && !past.size) return messages;
    return messages.map((m, n) => n === at ? { ...m, image: picture! } : past.has(n) ? { ...m, content: past.get(n)! } : m);
  }
  /** Right before a send, also a repeated one. Not allowed any more, or not known: the request goes without the bytes. */
  async recheck() {
    if (this.#picture && !(this.sees() && await this.allowed(this.#picture.facts).catch(() => false))) this.drop();
  }
  /** The model answered. */
  answered() {
    if (this.#picture && this.#sent) this.unused = true;
    this.drop();
  }
}

/** The answer to this look in the last round of calls. */
function answerOf(messages: ChatMessage[], number: number): number {
  let last = messages.length - 1;
  while (last >= 0 && messages[last].role !== "assistant") last--;
  const ids = new Set(messages[last]?.toolCalls?.filter(c => c.name === lookTool).map(c => c.id));
  return messages.findIndex((m, n) => n > last && m.role === "tool" && ids.has(m.toolCallId ?? "") && numberIn(m.content) === number);
}
/** Every other answer of a look: its picture is gone. */
function pastLooks(messages: ChatMessage[], but: number): Map<number, string> {
  const ids = new Set(messages.flatMap(m => m.toolCalls ?? []).filter(c => c.name === lookTool).map(c => c.id));
  const past = new Map<number, string>();
  messages.forEach((m, n) => {
    const number = n !== but && m.role === "tool" && ids.has(m.toolCallId ?? "") ? numberIn(m.content) : undefined;
    if (typeof number === "number") past.set(n, `Picture ${number} was here and is gone. Look again if you need to see the app.`);
  });
  return past;
}
function numberIn(content: string): unknown {
  try { return (JSON.parse(content) as { picture?: { number?: unknown } }).picture?.number; } catch { return undefined; }
}
