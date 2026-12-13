/**
 * YENI-15: the memory package has no client of its own. Every exported memory
 * function takes the caller's tenant-bound handle (`db: MemoryDb`, or a
 * `TenantTxRunner` for the consolidation engine) as a REQUIRED argument, so a
 * call without one is a compile error (checked by `tsc`, i.e. `pnpm build`).
 * Every call supplies all other arguments, so `db` / the runner is the ONLY missing
 * one. The `@ts-expect-error` lines fail the build if the argument ever becomes
 * optional again (an unused directive is an error).
 */
import { describe, it, expect } from "vitest";
import * as memory from "../index";
import * as dbModule from "../db";
import { storeEpisodicMemory, recallEpisodicMemory } from "../episodic";
import { storeSemanticMemory, recallSemanticMemory } from "../semantic";
import { storeProceduralMemory, recallProceduralMemory } from "../procedural";
import { searchMemory, searchMemoryText } from "../search";
import { addEdge, removeEdge, getRelatedMemories, findContradictions, getSubgraph } from "../graph";
import { embedMemoryItem, storeEmbedding } from "../embedding";
import { runConsolidation } from "../consolidation";

const never = (..._a: unknown[]) => {};
const input = {} as never;

// Type-only checks: never executed.
function typeChecks() {
  // @ts-expect-error db is required
  storeEpisodicMemory(input);
  // @ts-expect-error db is required
  storeSemanticMemory(input);
  // @ts-expect-error db is required
  storeProceduralMemory(input);
  // @ts-expect-error db is required
  recallEpisodicMemory("t", "c", "q", 5);
  // @ts-expect-error db is required
  recallSemanticMemory("t", "c", "q", 5);
  // @ts-expect-error db is required
  recallProceduralMemory("t", "c", "q", 5);
  // @ts-expect-error db is required
  searchMemory(input);
  // @ts-expect-error db is required
  searchMemoryText(input);
  // @ts-expect-error db is required
  addEdge(input);
  // @ts-expect-error db is required
  removeEdge("t", "from", "to", "supports");
  // @ts-expect-error db is required
  getRelatedMemories("t", "m", undefined, "both");
  // @ts-expect-error db is required
  findContradictions("t", "m");
  // @ts-expect-error db is required
  getSubgraph("t", "m", 2);
  // @ts-expect-error db is required
  embedMemoryItem("t", "m");
  // @ts-expect-error db is required
  storeEmbedding("t", "m", []);
  // @ts-expect-error the transaction runner is required
  runConsolidation("t");
}
never(typeChecks);

describe("memory package has no unbound client (YENI-15)", () => {
  it("db module exports no prisma client", () => {
    expect("prisma" in dbModule).toBe(false);
    expect("prisma" in memory).toBe(false);
  });
});
