/**
 * The per-minute limit of a tool for calls that begin at the same moment. The `tool_calls` rows are written after a call has run, so
 * a count of rows alone lets every call of one parallel turn through. Each call that is about to run takes a slot here first: counted
 * and taken in one step, kept for a minute from its start, given back when the call did not begin after all.
 *
 * It only ever refuses more than the rows do. A Redis that is away or slow refuses nothing: then the count of rows holds alone.
 */
import { randomUUID } from "node:crypto";
import { logger } from "../../lib/logger";
import { redis } from "../../lib/redis";

const WINDOW_MS = 60_000;
const ANSWER_MS = 1_000;
const TAKE = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - tonumber(ARGV[1]))
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], now, ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[1])
return 1`;

export const toolSlotKey = (companyId: string, toolName: string): string => `tool-minute:${companyId}:${toolName}`;

/** One per call of `executeTool`, which ends it with `end()` however the call went. */
export class ToolSlot {
  private held: { key: string; id: string } | null = null;
  private ran = false;

  /** The error text when the minute is full, else null. */
  async take(toolName: string, rateLimit: number | undefined, companyId: string): Promise<string | null> {
    if (!rateLimit || this.held) return null;
    const slot = { key: toolSlotKey(companyId, toolName), id: randomUUID() };
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("no answer in time")), ANSWER_MS); });
    const asked = (async () => redis.eval(TAKE, 1, slot.key, WINDOW_MS, rateLimit, slot.id))();
    asked.catch(() => undefined); // it may still fail after the time above
    this.held = slot;
    try {
      if (await Promise.race([asked, late]) !== 0) return null;
      this.held = null;
      return `Rate limit exceeded: ${rateLimit}/${rateLimit} calls/min for "${toolName}"`;
    } catch (err) {
      logger.warn({ toolName, err: err instanceof Error ? err.message : "error" }, "Calls of this minute could not be counted together");
      return null;
    } finally { clearTimeout(timer); }
  }

  /** The call begins now: from here on the slot counts, whatever becomes of the call. */
  began(): void { this.ran = true; }

  end(): void {
    if (!this.held || this.ran) return;
    const { key, id } = this.held;
    this.held = null;
    void (async () => redis.zrem(key, id))().catch(() => undefined);
  }
}
