import { beforeEach, expect, it, vi } from "vitest";
import { settingsRouter } from "../router";
import { buildTenantProviderChain } from "../../../services/provider-chain";

const rows = vi.hoisted(() => [] as any[]);
vi.mock("../../../lib/db", () => {
  const prisma = {
    userAIConfig: {
      findFirst: () => rows.find(r => r.isDefault),
      findMany: () => rows,
      findUnique: ({ where }: any) => rows.find(r => r.provider === where.tenantId_provider.provider),
      create: ({ data }: any) => rows.push({ ...data, createdAt: new Date() }),
      update: ({ where, data }: any) => {
        expect(where.tenantId_provider.tenantId).toBe("tenant");
        Object.assign(rows.find(r => r.provider === where.tenantId_provider.provider), data);
      },
    },
    activityLog: { create: vi.fn() },
  };
  return { prisma, tenantTx: (fn: any) => fn(prisma) };
});
vi.mock("../../../lib/encryption", () => ({
  encryptForTenant: () => "cipher", decryptForTenant: () => "masked",
}));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: vi.fn() }));
vi.mock("../../../config/env", () => ({ env: { OFFLINE_MODE: false } }));

async function settings(body?: object) {
  const path = body ? "/ai-config" : "/ai-config/providers";
  const route = (settingsRouter as any).stack.find((l: any) =>
    l.route?.path === path && l.route.methods[body ? "put" : "get"]).route;
  const json = vi.fn();
  await route.stack.at(-1).handle({ body, auth: { tenantId: "tenant", userId: "user" } },
    { json }, (err: unknown) => { throw err; });
  return json.mock.calls[0][0];
}
const chain = async () => (await buildTenantProviderChain("tenant")).map(l => l.provider);
beforeEach(() => {
  rows.length = 0;
  rows.push({ provider: "OPENAI", model: "main", isDefault: true, fallbackOrder: null,
    encryptedApiKey: "original", createdAt: new Date() });
});

it("persists full and rank-only saves and returns the real failover order", async () => {
  for (const [provider, fallbackOrder] of [["GOOGLE", 1], ["GROQ", 2]]) {
    await settings({ provider, model: "backup", apiKey: "test-only", fallbackOrder });
  }
  await settings({ provider: "GOOGLE", model: "updated", fallbackOrder: 3 });
  expect((await settings()).providers.map((p: any) => p.provider)).toEqual(["OPENAI", "GROQ", "GOOGLE"]);
  expect(await chain()).toEqual(["OPENAI", "GROQ", "GOOGLE"]);
  for (const provider of ["GOOGLE", "GROQ"]) await settings({ provider, fallbackOrder: null });
  expect(rows[1]).toMatchObject({ encryptedApiKey: "cipher", model: "updated", fallbackOrder: null });
  expect(await chain()).toEqual(["OPENAI"]);
});
it("keeps a local default local even with a saved cloud rank", async () => {
  rows[0].provider = "OLLAMA";
  await settings({ provider: "GROQ", model: "backup", apiKey: "test-only", fallbackOrder: 1 });
  expect((await settings()).providers).toHaveLength(1);
  expect(await chain()).toEqual(["OLLAMA"]);
});
it.each([0, -1, 1.5, "1", 2147483648])("rejects invalid order %s", async fallbackOrder => {
  await expect(settings({ provider: "GROQ", model: "backup", fallbackOrder })).rejects.toThrow();
  expect(rows).toHaveLength(1);
});
it("rejects stale edits of the default or missing providers", async () => {
  for (const provider of ["OPENAI", "GROQ"]) {
    await expect(settings({ provider, fallbackOrder: null })).rejects.toThrow();
  }
});
it.each(["DEEPSEEK", "KIMI", "QWEN", "ZHIPU"])("can rank every stored %s provider", async provider => {
  rows.push({ ...rows[0], provider, isDefault: false });
  await settings({ provider, fallbackOrder: 2 });
  expect(await chain()).toEqual(["OPENAI", provider]);
  await settings({ provider, fallbackOrder: null });
  expect(await chain()).toEqual(["OPENAI"]);
});
it("can remove a local backup without a current paid plan", async () => {
  rows.push({ ...rows[0], provider: "OLLAMA", isDefault: false, fallbackOrder: 1 });
  await settings({ provider: "OLLAMA", fallbackOrder: null });
  expect(await chain()).toEqual(["OPENAI"]);
});
