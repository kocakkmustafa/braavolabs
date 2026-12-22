/**
 * OTO-09 b — the replay marker of one provider-native delivery.
 *
 *  processing  set when the delivery is accepted, 5 minutes: if this process dies before anything
 *              could start, the delivery can be sent again.
 *  starting    set just before the first run is created, for the full replay time: from here a run
 *              may exist, so the marker must not lapse by itself.
 *  done        at least one run started. Only now is another copy a "duplicate" (200); in the two
 *              earlier phases it is "busy" (503), because the first copy may still fail and a 200
 *              would end the provider's retries.
 *
 * A delivery that started nothing drops its marker. The value carries a random token and every
 * change compares it atomically, so a stalled handler never touches the marker of a later copy.
 */
import crypto from "crypto";
import type { Redis } from "ioredis";
import { NATIVE_REPLAY_TTL_S } from "./provider-signature";

export const PROCESSING_TTL_S = 5 * 60;

// ARGV: expected value, next value ("" deletes), ttl in seconds
const SWAP = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == '' then return redis.call('DEL', KEYS[1]) end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1`;

type Client = Pick<Redis, "set" | "get" | "eval">;

export class ReplayMarker {
  private phase: "processing" | "starting" | "done" = "processing";
  private constructor(private readonly redis: Client, private readonly key: string, private readonly token: string) {}

  static async claim(redis: Client, key: string): Promise<ReplayMarker | "busy" | "duplicate"> {
    const token = crypto.randomUUID();
    if (await redis.set(key, `processing:${token}`, "EX", PROCESSING_TTL_S, "NX") !== null) return new ReplayMarker(redis, key, token);
    return (await redis.get(key))?.startsWith("done:") ? "duplicate" : "busy";
  }

  /** Throws when the marker is no longer ours: nothing may be started then. */
  async starting(): Promise<void> {
    if (this.phase !== "processing") return;
    if (!await this.swap(`starting:${this.token}`)) throw new Error("Webhook replay marker was lost");
    this.phase = "starting";
  }

  async done(): Promise<void> {
    if (this.phase === "done") return;
    if (await this.swap(`done:${this.token}`)) this.phase = "done";
  }

  async drop(): Promise<void> {
    await this.swap("");
  }

  private async swap(next: string): Promise<boolean> {
    return await this.redis.eval(SWAP, 1, this.key, `${this.phase}:${this.token}`, next, NATIVE_REPLAY_TTL_S) === 1;
  }
}
