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
 * A delivery that started nothing drops its marker. The value is `<phase>:<token>` and every change
 * compares the random token atomically, so a stalled handler never touches the marker of a later
 * copy. The phase is not compared: a change whose reply was lost must not lock its own owner out.
 */
import crypto from "crypto";
import type { Redis } from "ioredis";
import { NATIVE_REPLAY_TTL_S } from "./provider-signature";

export const PROCESSING_TTL_S = 5 * 60;

// ARGV: owner token, next phase ("" deletes), ttl in seconds
const MOVE = `
local value = redis.call('GET', KEYS[1])
if not value or string.sub(value, -string.len(ARGV[1])) ~= ARGV[1] then return 0 end
if ARGV[2] == '' then return redis.call('DEL', KEYS[1]) end
redis.call('SET', KEYS[1], ARGV[2] .. ':' .. ARGV[1], 'EX', ARGV[3])
return 1`;

type Client = Pick<Redis, "set" | "get" | "eval">;

/**
 * OTO-09 w: the one-shot marker of our own signature scheme (one key per signature, a few minutes).
 * True when another copy holds it. When only the reply of the first SET is lost, ioredis sends it again
 * after reconnecting and gets null for our own marker: the random value tells the two apart, so the
 * first copy is never answered as its own duplicate.
 */
export async function heldByAnotherCopy(redis: Pick<Redis, "set" | "get">, key: string, ttlSeconds: number): Promise<boolean> {
  const token = crypto.randomUUID();
  if (await redis.set(key, token, "EX", ttlSeconds, "NX") !== null) return false;
  return await redis.get(key) !== token;
}

export class ReplayMarker {
  private phase: "processing" | "starting" | "done" = "processing";
  private constructor(private readonly redis: Client, private readonly key: string, private readonly token: string) {}

  static async claim(redis: Client, key: string): Promise<ReplayMarker | "busy" | "duplicate"> {
    const token = crypto.randomUUID();
    const ours = `processing:${token}`;
    if (await redis.set(key, ours, "EX", PROCESSING_TTL_S, "NX") !== null) return new ReplayMarker(redis, key, token);
    const value = await redis.get(key);
    // The first reply was lost and ioredis sent the SET again after reconnecting: the marker is our own.
    if (value === ours) return new ReplayMarker(redis, key, token);
    return value?.startsWith("done:") ? "duplicate" : "busy";
  }

  /** Throws when the marker is no longer ours: nothing may be started then. */
  async starting(): Promise<void> {
    if (this.phase !== "processing") return;
    if (!await this.move("starting")) throw new Error("Webhook replay marker was lost");
    this.phase = "starting";
  }

  async done(): Promise<void> {
    if (this.phase === "done") return;
    if (await this.move("done")) this.phase = "done";
  }

  async drop(): Promise<void> {
    await this.move("");
  }

  private async move(next: "starting" | "done" | ""): Promise<boolean> {
    return await this.redis.eval(MOVE, 1, this.key, this.token, next, NATIVE_REPLAY_TTL_S) === 1;
  }
}
