/** SOH-08: an agent reads the share of its role, and an owner says which roles read an item (memory/agent-memory.md). */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const SWITCHES = ["MEMORY_IN_PROMPT", "MEMORY_CONSENT", "MEMORY_SAVED_READ", "MEMORY_SAVED_EDIT", "MEMORY_EDIT_RECOVERY", "MEMORY_ROLE_LIMIT"];
const TOOLS = ["recall_memory", "knowledge_base_search", "consolidate_memories"];

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("memory by agent role", () => {
  let db: ReturnType<typeof makeClient>;
  let own: Awaited<ReturnType<typeof seedTenant>>;
  let foreign: Awaited<ReturnType<typeof seedTenant>>;
  let siblingId: string;
  let userId: string;
  let runId: string;
  let agents: Record<string, string>;
  let memory: typeof import("../../modules/memory/prompt-memory");
  let limits: typeof import("../../modules/memory/role-limit");
  let options: typeof import("../../modules/memory/options");
  let edits: typeof import("../../modules/memory/edit");
  let tools: typeof import("../../modules/agent/tool-executor");
  let actors: typeof import("../../modules/marketplace/run-actor");
  let closing: (() => Promise<unknown>)[] = [];

  beforeAll(async () => {
    process.env.REDIS_URL = process.env.TEST_REDIS_URL;
    memory = await import("../../modules/memory/prompt-memory");
    limits = await import("../../modules/memory/role-limit");
    options = await import("../../modules/memory/options");
    edits = await import("../../modules/memory/edit");
    tools = await import("../../modules/agent/tool-executor");
    actors = await import("../../modules/marketplace/run-actor");
    const { prisma } = await import("../../lib/db");
    const { redis } = await import("../../lib/redis");
    closing = [async () => prisma.$disconnect(), async () => redis.disconnect()];
  }, 60_000);

  const item = (content: string, roles: string[] | null = null, more: object = {}) => db.memoryItem.create({ data: {
    companyId: own.companyId, type: "SEMANTIC", status: "APPROVED", content: `note ${content}`, roleLimited: roles !== null, agentRoles: roles ?? [], ...more } });
  const read = (id: string) => db.memoryItem.findUniqueOrThrow({ where: { id } });
  const hire = async (role: string, companyId = own.companyId) =>
    (await db.agent.create({ data: { companyId, name: `Agent ${role}`, role, systemPrompt: "test", tools: TOOLS } })).id;
  const stepOf = async (role: string) => ({ tenantId: own.tenantId, companyId: own.companyId, runId, runStepId: (await db.runStep.create({
    data: { runId, agentId: agents[role]!, status: "RUNNING", stepIndex: 0, name: role, reasoning: "test" } })).id });
  const worker = <T>(work: () => Promise<T>) => runWithoutTenant("worker:pipeline-runs", work);
  const words = (value: unknown) => [...new Set(JSON.stringify(value).match(/note \w+/g) ?? [])].map(one => one.slice(5)).sort();
  /** What an agent of this role gets, on each of its three ways. */
  const use = async (role: string, tool: string, input: object = { query: "note" }) =>
    (await worker(async () => tools.executeTool(tool, { companyId: own.companyId, ...input }, { ...await stepOf(role), autonomy: "AUTONOMOUS" }))).output as Record<string, unknown>;
  const reads = async (role: string) => ({
    recall: words(await use(role, "recall_memory")),
    search: words(await use(role, "knowledge_base_search")),
    prompt: words(await worker(async () => memory.savedMemoryNote(await stepOf(role)))),
  });
  const everywhere = (...found: string[]) => ({ recall: found.sort(), search: found, prompt: found });

  beforeEach(async () => {
    db ??= makeClient();
    own = await seedTenant(db, "roles");
    foreign = await seedTenant(db, "roles-foreign");
    siblingId = (await db.company.create({ data: { tenantId: own.tenantId, name: "Sibling", slug: randomUUID() } })).id;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: own.tenantId, role: "ADMIN", email: `${userId}@example.invalid` } });
    await db.companyMember.createMany({ data: [own.companyId, siblingId].map(companyId => ({ tenantId: own.tenantId, companyId, userId, role: "OWNER" as const })) });
    agents = Object.fromEntries(await Promise.all(["writer", "analyst", "Writer", "write"].map(async role => [role, await hire(role)])));
    runId = (await db.$transaction(async tx => {
      await actors.markManualMcpStart(tx, userId);
      return tx.run.create({ data: { tenantId: own.tenantId, pipelineId: own.pipelineId, workspaceId: own.companyId, ownerUserId: userId, status: "PENDING" } });
    })).id;
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    for (const name of SWITCHES) vi.stubEnv(name, "true");
  }, 30_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    await dropTenants(db, [own.tenantId, foreign.tenantId]);
  });
  afterAll(async () => { await db?.$disconnect(); for (const close of closing) await close(); });

  describe("what an agent reads", () => {
    it("is what every role reads and what names its own role, letter for letter, by search and with its step", async () => {
      await item("shared");
      await item("forWriter", ["writer"]);
      await item("forBoth", ["analyst", "writer"]);
      const analyst = await item("forAnalyst", ["analyst"]);
      const nobody = await item("forNobody", []);
      expect(await reads("writer")).toEqual(everywhere("forBoth", "forWriter", "shared"));
      expect(await reads("Writer")).toEqual(everywhere("shared"));
      expect(await reads("write")).toEqual(everywhere("shared"));
      // What was not read is not counted as used either.
      for (const { id } of [analyst, nobody]) expect(await read(id)).toMatchObject({ useCount: 0, lastUsedAt: null });
      expect(await reads("analyst")).toEqual(everywhere("forAnalyst", "forBoth", "shared"));
    });

    it("stays the share of its role when the setting is switched off", async () => {
      await item("shared");
      await item("forWriter", ["writer"]);
      vi.stubEnv("MEMORY_ROLE_LIMIT", "false");
      expect(await reads("analyst")).toEqual(everywhere("shared"));
      expect(await reads("writer")).toEqual(everywhere("forWriter", "shared"));
    });

    it("follows the role the agent has now", async () => {
      await item("forWriter", ["writer"]);
      expect(await reads("analyst")).toEqual(everywhere());
      await db.agent.update({ where: { id: agents.analyst! }, data: { role: "writer" } });
      expect(await reads("analyst")).toEqual(everywhere("forWriter"));
    });

    it("holds for entries that wait for a review, and for what an agent retires", async () => {
      const day = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
      await item("waitsForWriter", ["writer"], { status: "CANDIDATE" });
      const mine = await item("oldForAnalyst", ["analyst"], { lastUsedAt: day });
      const other = await item("oldForWriter", ["writer"], { lastUsedAt: day });
      expect(words(await use("analyst", "recall_memory"))).toEqual(["oldForAnalyst"]);
      expect(words(await use("writer", "recall_memory"))).toEqual(["oldForWriter", "waitsForWriter"]);
      for (const { id } of [mine, other]) await db.memoryItem.update({ where: { id }, data: { lastUsedAt: day } });
      expect(await use("analyst", "consolidate_memories", {})).toMatchObject({ deprecated: 1 });
      expect([(await read(mine.id)).status, (await read(other.id)).status]).toEqual(["DEPRECATED", "APPROVED"]);
    });

    it("keeps the company and the tenant apart also for the same role", async () => {
      await item("own", ["writer"]);
      await item("sibling", ["writer"], { companyId: siblingId });
      await item("foreign", ["writer"], { companyId: foreign.companyId });
      expect(await reads("writer")).toEqual(everywhere("own"));
    });
  });

  describe("the setting", () => {
    const version = "memory-roles.v1";
    type Actor = { tenantId: string; userId: string };
    const as = <T>(work: (actor: Actor) => Promise<T>, actor = { tenantId: own.tenantId, userId }) => runWithTenant(actor.tenantId, () => work(actor));
    const look = (id: string, companyId = own.companyId, actor?: Actor) => as(who => limits.roleLimit(who, id, { companyId }), actor);
    const set = (id: string, from: string[] | null, to: string[] | null, over: object = {}, actor?: Actor) =>
      as(who => limits.changeRoleLimit(who, id, { version, companyId: own.companyId, confirmed: true, from, to, ...over }), actor);
    const logs = () => db.activityLog.findMany({ where: { tenantId: own.tenantId, action: "memory.roles.changed" }, orderBy: { createdAt: "asc" } });
    const correct = (saved: { id: string; updatedAt: Date }, content: string) => as(actor => edits.editMemory(actor, saved.id, {
      version: "memory-edit.v1", action: "PROPOSE", confirmed: true, companyId: own.companyId, content, updatedAt: saved.updatedAt.toISOString() }));

    it("shows the roles of the company, stores a choice with its author and leaves the text and its version alone", async () => {
      await hire("elsewhere", siblingId);
      // An agent without a role reads what is for every role; there is nothing to choose.
      await hire("");
      const saved = await item("text");
      const companyRoles = ["Writer", "analyst", "write", "writer"];
      expect(await look(saved.id)).toEqual({ version, id: saved.id, roles: null, companyRoles });
      expect(await set(saved.id, null, ["writer", "analyst", "writer"])).toEqual({ version, id: saved.id, roles: ["analyst", "writer"] });
      expect(await read(saved.id)).toEqual({ ...saved, roleLimited: true, agentRoles: ["analyst", "writer"] });
      expect(await look(saved.id)).toMatchObject({ roles: ["analyst", "writer"] });
      await set(saved.id, ["writer", "analyst"], []);
      expect(await reads("writer")).toEqual(everywhere());
      await set(saved.id, [], null);
      expect(await reads("writer")).toEqual(everywhere("text"));
      // The same choice again is no change.
      await set(saved.id, null, null);
      const written = await logs();
      expect(written.map(({ details }) => details)).toEqual([[null, ["analyst", "writer"]], [["analyst", "writer"], []], [[], null]]
        .map(([from, to]) => ({ version, companyId: own.companyId, from, to })));
      expect(written[0]).toMatchObject({ actor: userId, resource: "memory", resourceId: saved.id });
      expect(JSON.stringify(written)).not.toContain("note text");
    });

    it("never writes over a choice the person has not seen, also when two come at once", async () => {
      const saved = await item("text", ["writer"]);
      await expect(set(saved.id, null, ["analyst"])).rejects.toMatchObject({ statusCode: 409 });
      await expect(set(saved.id, [], null)).rejects.toMatchObject({ statusCode: 409 });
      const both = await Promise.allSettled([set(saved.id, ["writer"], ["analyst"]), set(saved.id, ["writer"], null)]);
      expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(both.find(({ status }) => status === "rejected")).toMatchObject({ reason: { statusCode: 409 } });
      expect(await logs()).toHaveLength(1);
    });

    it("takes only roles of this company, and keeps one that stands there although nobody has it now", async () => {
      await hire("elsewhere", siblingId);
      const saved = await item("text", ["gone", "writer"]);
      for (const role of ["elsewhere", "WRITER", "nobody"]) await expect(set(saved.id, ["gone", "writer"], ["writer", role])).rejects.toMatchObject({ statusCode: 400 });
      expect(await set(saved.id, ["gone", "writer"], ["gone", "analyst"])).toMatchObject({ roles: ["analyst", "gone"] });
      await set(saved.id, ["analyst", "gone"], ["analyst"]);
      await expect(set(saved.id, ["analyst"], ["analyst", "gone"])).rejects.toMatchObject({ statusCode: 400 });
    });

    it("is there for saved and waiting entries of the own company only", async () => {
      const [waiting, retired, sibling, theirs] = [await item("a", null, { status: "CANDIDATE" }), await item("b", null, { status: "DEPRECATED" }),
        await item("c", null, { companyId: siblingId }), await item("d", null, { companyId: foreign.companyId })];
      expect(await set(waiting.id, null, ["writer"])).toMatchObject({ roles: ["writer"] });
      for (const { id } of [retired, sibling, theirs, { id: "missing" }]) {
        await expect(look(id)).rejects.toMatchObject({ statusCode: 404 });
        await expect(set(id, null, ["writer"])).rejects.toMatchObject({ statusCode: 404 });
      }
      await expect(set(theirs.id, null, [], { companyId: foreign.companyId })).rejects.toMatchObject({ statusCode: 404 });
      for (const { id } of [retired, sibling, theirs]) expect(await read(id)).toMatchObject({ roleLimited: false });
    });

    it("belongs to an owner of the company who also runs the workspace, while the switches are on", async () => {
      const saved = await item("text");
      const refused = async () => {
        await expect(look(saved.id)).rejects.toMatchObject({ statusCode: 404 });
        await expect(set(saved.id, null, ["writer"])).rejects.toMatchObject({ statusCode: 404 });
        expect(await read(saved.id)).toEqual(saved);
        expect((await as(actor => options.memoryOptions(actor, { companyId: own.companyId }))).roles).toBe(false);
      };
      expect((await as(actor => options.memoryOptions(actor, { companyId: own.companyId }))).roles).toBe(true);
      for (const name of ["MEMORY_ROLE_LIMIT", "MEMORY_SAVED_READ"]) {
        for (const value of ["false", "TRUE", ""]) { vi.stubEnv(name, value); await refused(); }
        vi.stubEnv(name, "true");
      }
      const member = { where: { tenantId: own.tenantId, companyId: own.companyId, userId } };
      await db.companyMember.updateMany({ ...member, data: { role: "MEMBER" } });
      await refused();
      await db.companyMember.updateMany({ ...member, data: { role: "OWNER" } });
      await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
      await refused();
      expect(await logs()).toEqual([]);
    });

    it.each([{ confirmed: false }, { version: "v0" }, { to: "writer" }, { to: [""] }, { to: undefined }, { from: undefined }, { more: 1 }])("refuses a strange request (%j)", async over => {
      const saved = await item("text");
      await expect(set(saved.id, null, ["writer"], over)).rejects.toMatchObject({ name: "ZodError" });
      expect(await read(saved.id)).toEqual(saved);
    });

    it("goes with a correction: it is read by the roles of its entry, while it waits and afterwards", async () => {
      const saved = await item("first", ["writer"]);
      const { candidateId } = await correct(saved, "note second");
      expect(await read(candidateId)).toMatchObject({ status: "CANDIDATE", roleLimited: true, agentRoles: ["writer"] });
      expect((await reads("analyst")).recall).toEqual([]);
      // A change of the entry changes both, and the correction stays bound to the same version of the text.
      await set(saved.id, ["writer"], ["analyst"]);
      for (const id of [saved.id, candidateId]) expect(await read(id)).toMatchObject({ roleLimited: true, agentRoles: ["analyst"] });
      expect(await read(candidateId)).toMatchObject({ editParentAt: (await read(saved.id)).updatedAt });
      expect((await reads("writer")).recall).toEqual([]);
      // It has no setting of its own while it waits.
      await expect(look(candidateId)).rejects.toMatchObject({ statusCode: 404 });
      await expect(set(candidateId, ["analyst"], null)).rejects.toMatchObject({ statusCode: 404 });
    });

    it("goes with the way back to the version before", async () => {
      const old = await item("old", null, { status: "DEPRECATED" });
      const saved = await item("new", ["writer"], { editParentId: old.id, editParentAt: old.updatedAt, editProposerId: userId, promotedAt: new Date() });
      const { candidateId } = await as(actor => edits.editMemory(actor, saved.id, { version: "memory-edit.v1", action: "RESTORE", confirmed: true,
        companyId: own.companyId, updatedAt: saved.updatedAt.toISOString(), previousId: old.id, previousUpdatedAt: old.updatedAt.toISOString() }));
      expect(await read(candidateId)).toMatchObject({ content: "note old", roleLimited: true, agentRoles: ["writer"] });
      // An entry that once was a correction has its own setting again.
      expect(await look(saved.id)).toMatchObject({ roles: ["writer"] });
    });

    it("waits for an approval that is under way, and neither blocks it nor writes into what is over", async () => {
      const saved = await item("first");
      const { candidateId } = await correct(saved, "note second");
      let change!: Promise<unknown>;
      // The order of consent.ts: the correction first, its entry at the end.
      await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM memory_items WHERE id = ${candidateId} FOR UPDATE`;
        change = set(saved.id, null, ["writer"]).then(() => "changed", error => error);
        await vi.waitFor(async () => {
          const [{ waiting }] = await db.$queryRaw<[{ waiting: bigint }]>`SELECT count(*) AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%memory_items%'`;
          if (!waiting) throw new Error("not there yet");
        }, { timeout: 5_000 });
        await tx.memoryItem.update({ where: { id: saved.id }, data: { status: "DEPRECATED" } });
        await tx.memoryItem.update({ where: { id: candidateId }, data: { status: "APPROVED" } });
      });
      expect(await change).toMatchObject({ statusCode: 404 });
      for (const id of [saved.id, candidateId]) expect(await read(id)).toMatchObject({ roleLimited: false });
    });

    it("and a correction that replaces the one of a former owner do not wait for each other", async () => {
      const former = randomUUID();
      await db.user.create({ data: { id: former, tenantId: own.tenantId, role: "ADMIN", email: `${former}@example.invalid` } });
      for (let turn = 0; turn < 12; turn++) {
        const saved = await item(`first${turn}`);
        const old = await item(`old${turn}`, null, { status: "CANDIDATE", editParentId: saved.id, editParentAt: saved.updatedAt, editProposerId: former });
        const [, proposal] = await Promise.all([set(saved.id, null, ["writer"]), correct(saved, `note second${turn}`)]);
        for (const id of [saved.id, proposal.candidateId]) expect(await read(id)).toMatchObject({ roleLimited: true, agentRoles: ["writer"] });
        expect(await read(old.id)).toMatchObject({ status: "DEPRECATED" });
      }
    });

    it("takes a role as long as an agent may have it", async () => {
      const long = "r".repeat(3000);
      await hire(long);
      const saved = await item("text");
      await set(saved.id, null, [long]);
      expect(await read(saved.id)).toMatchObject({ roleLimited: true, agentRoles: [long] });
    });

    it("leaves no correction behind that is written at the same moment", async () => {
      for (let turn = 0; turn < 8; turn++) {
        const saved = await item(`first${turn}`);
        const [, proposal] = await Promise.all([set(saved.id, null, ["writer"]), correct(saved, `note second${turn}`)]);
        for (const id of [saved.id, proposal.candidateId]) expect(await read(id)).toMatchObject({ roleLimited: true, agentRoles: ["writer"] });
      }
    });
  });

  it("is kept by the database: no list without the limit, and no empty name of a role", async () => {
    const { id } = await item("text");
    await expect(db.memoryItem.update({ where: { id }, data: { agentRoles: ["writer"] } })).rejects.toThrow(/memory_items_agent_roles_check/);
    await expect(db.$executeRaw`UPDATE memory_items SET role_limited = true, agent_roles = ARRAY[NULL]::text[] WHERE id = ${id}`).rejects.toThrow(/memory_items_agent_roles_check/);
    // A row that names neither, as an older server writes it.
    await db.$executeRaw`INSERT INTO memory_items (id, company_id, type, content, updated_at) VALUES (${id + "2"}, ${own.companyId}, 'SEMANTIC', 'old writer', now())`;
    expect(await read(id + "2")).toMatchObject({ roleLimited: false, agentRoles: [] });
  });
});
