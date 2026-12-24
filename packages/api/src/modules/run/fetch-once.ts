import { createHash } from "node:crypto";
import { logger } from "../../lib/logger";
import { freshness } from "./executor-contract";

type Store = { set(name: string, value: string, px: "PX", ttl: number, nx: "NX"): Promise<unknown> };

/** Longer than a proof can stay fresh, also when clocks differ or a copy that was still fresh waited long for the database. */
const keepMs = freshness.pastMs + freshness.futureMs + 600_000;
const answerMs = 2_000;

/**
 * True for the first use of one signed `fetch` statement, over all API hosts (Redis). False when it was used
 * before, or when Redis does not answer: then nothing is released and the computer polls again.
 */
export async function firstFetchUse(statement: string, store?: Store): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const redis = store ?? (await import("../../lib/redis")).redis as unknown as Store;
    const used = redis.set("executor:fetch:" + createHash("sha256").update(statement).digest("hex"), "1", "PX", keepMs, "NX");
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), answerMs); });
    return await Promise.race([used, late]) === "OK";
  } catch {
    logger.warn("Executor fetch refused: its single use could not be recorded");
    return false;
  } finally {
    clearTimeout(timer);
  }
}
