import type { MemoryEdgeInput } from "@ai-company-os/core";
import { assertTenantId, type MemoryDb, type TenantScoped } from "./db";
import { logger } from "./logger";

/**
 * Memory Graph — manages edges between memory items.
 * Relations: supports, contradicts, derives_from, generalizes, specializes
 */

/**
 * Add (upsert) an edge. BOTH endpoints must belong to `tenantId`; otherwise
 * nothing is written and the call throws (a cross-tenant edge is never created).
 */
export async function addEdge(
  input: TenantScoped<MemoryEdgeInput>,
  db: MemoryDb,
): Promise<string> {
  assertTenantId("addEdge", input.tenantId);
  const { tenantId } = input;

  const endpoints = [...new Set([input.fromId, input.toId])];
  const owned = await db.memoryItem.findMany({
    where: { id: { in: endpoints }, company: { tenantId } },
    select: { id: true },
  });
  if (owned.length !== endpoints.length) {
    throw new Error("addEdge: memory item not found for tenant");
  }

  const edge = await db.memoryEdge.upsert({
    where: {
      fromId_toId_relation: {
        fromId: input.fromId,
        toId: input.toId,
        relation: input.relation,
      },
    },
    update: { weight: input.weight ?? 1.0 },
    create: {
      fromId: input.fromId,
      toId: input.toId,
      relation: input.relation,
      weight: input.weight ?? 1.0,
    },
  });

  logger.debug(
    { tenantId, edgeId: edge.id, from: input.fromId, to: input.toId, relation: input.relation },
    "Memory edge added",
  );

  return edge.id;
}

/** Remove an edge only when both endpoints belong to `tenantId` (else no-op). */
export async function removeEdge(
  tenantId: string,
  fromId: string,
  toId: string,
  relation: string,
  db: MemoryDb,
): Promise<void> {
  assertTenantId("removeEdge", tenantId);
  await db.memoryEdge.deleteMany({
    where: {
      fromId,
      toId,
      relation,
      from: { company: { tenantId } },
      to: { company: { tenantId } },
    },
  });
}

/**
 * Neighbours of a memory item. The anchor AND every returned neighbour must
 * belong to `tenantId`: edges whose far end lives in another tenant are dropped.
 */
export async function getRelatedMemories(
  tenantId: string,
  memoryItemId: string,
  relation: string | undefined,
  direction: "outgoing" | "incoming" | "both" = "both",
  db: MemoryDb,
  approvedCompanyId?: string,
): Promise<
  Array<{
    id: string;
    content: string;
    type: string;
    relation: string;
    weight: number;
    direction: "outgoing" | "incoming";
  }>
> {
  const results: Array<{
    id: string;
    content: string;
    type: string;
    relation: string;
    weight: number;
    direction: "outgoing" | "incoming";
  }> = [];

  assertTenantId("getRelatedMemories", tenantId);
  const endpoint = {
    company: { tenantId },
    ...(approvedCompanyId !== undefined && { companyId: approvedCompanyId, status: "APPROVED" as const }),
  };
  const sameTenant = { from: endpoint, to: endpoint };

  if (direction === "outgoing" || direction === "both") {
    const outgoing = await db.memoryEdge.findMany({
      where: {
        fromId: memoryItemId,
        ...sameTenant,
        ...(relation && { relation }),
      },
      include: { to: true },
    });
    for (const edge of outgoing) {
      results.push({
        id: edge.to.id,
        content: edge.to.content,
        type: edge.to.type,
        relation: edge.relation,
        weight: edge.weight,
        direction: "outgoing",
      });
    }
  }

  if (direction === "incoming" || direction === "both") {
    const incoming = await db.memoryEdge.findMany({
      where: {
        toId: memoryItemId,
        ...sameTenant,
        ...(relation && { relation }),
      },
      include: { from: true },
    });
    for (const edge of incoming) {
      results.push({
        id: edge.from.id,
        content: edge.from.content,
        type: edge.from.type,
        relation: edge.relation,
        weight: edge.weight,
        direction: "incoming",
      });
    }
  }

  return results;
}

/**
 * Find contradicting memories for a given memory item.
 */
export async function findContradictions(
  tenantId: string,
  memoryItemId: string,
  db: MemoryDb,
): Promise<Array<{ id: string; content: string }>> {
  const related = await getRelatedMemories(tenantId, memoryItemId, "contradicts", "both", db);
  return related.map((r) => ({ id: r.id, content: r.content }));
}

/**
 * Get the full subgraph around a memory item (BFS up to depth).
 */
export async function getSubgraph(
  tenantId: string,
  memoryItemId: string,
  maxDepth = 2,
  db: MemoryDb,
): Promise<Map<string, Array<{ targetId: string; relation: string; weight: number }>>> {
  assertTenantId("getSubgraph", tenantId);
  const graph = new Map<string, Array<{ targetId: string; relation: string; weight: number }>>();
  const visited = new Set<string>();
  const queue: Array<{ id: string; depth: number }> = [{ id: memoryItemId, depth: 0 }];

  while (queue.length > 0) {
    const { id, depth } = queue.shift()!;
    if (visited.has(id) || depth > maxDepth) continue;
    visited.add(id);

    const edges = await db.memoryEdge.findMany({
      where: {
        fromId: id,
        from: { company: { tenantId } },
        to: { company: { tenantId } },
      },
    });

    const connections = edges.map((e) => ({
      targetId: e.toId,
      relation: e.relation,
      weight: e.weight,
    }));

    graph.set(id, connections);

    for (const conn of connections) {
      if (!visited.has(conn.targetId)) {
        queue.push({ id: conn.targetId, depth: depth + 1 });
      }
    }
  }

  return graph;
}
