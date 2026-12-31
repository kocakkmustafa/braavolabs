/** No tool that an agent calls writes a decided state on a draft: only the draft page of a person does. */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const updateMany = vi.hoisted(() => vi.fn());
const findFirst = vi.hoisted(() => vi.fn());
const create = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/db", () => ({ prisma: { draft: { updateMany, findFirst, create } } }));

import { getTool, getToolMeta } from "../registry";
import { withActingScope } from "../tool-executor";

const call = (name: string, input: Record<string, unknown>, companyId: string | null = "co-1") =>
  getTool(name)!.handler(withActingScope(name, input, "t-1", companyId)) as Promise<any>;

beforeEach(() => {
  updateMany.mockReset().mockResolvedValue({ count: 1 });
  findFirst.mockReset().mockResolvedValue(null);
  create.mockReset().mockResolvedValue({ id: "d-1" });
});

describe("schedule_content", () => {
  it("writes only the time, only on a waiting draft of the acting company", async () => {
    expect(getToolMeta("schedule_content")).toMatchObject({ injectTenantId: true });
    const answer = await call("schedule_content", { draftId: "d-1", publishAt: "2027-01-05T09:00:00+03:00", companyId: "co-9", tenantId: "t-9" });
    expect(answer).toMatchObject({ draftId: "d-1", status: "PENDING", note: expect.stringMatching(/person.*nothing publishes it/) });
    expect(updateMany.mock.calls).toEqual([[{
      where: { id: "d-1", companyId: "co-1", company: { tenantId: "t-1" }, status: "PENDING" },
      data: { scheduledAt: new Date("2027-01-05T06:00:00Z") },
    }]]);
  });

  it("without a company, or with a text that is no date, writes nothing and says why", async () => {
    expect(await call("schedule_content", { draftId: "d-1", publishAt: "2027-01-05" }, null)).toMatchObject({ status: "FAILED", error: "Draft not found: d-1" });
    expect(await call("schedule_content", { draftId: "d-1", publishAt: "next Friday" })).toMatchObject({ status: "FAILED", error: expect.stringContaining("ISO 8601") });
    expect(updateMany).not.toHaveBeenCalled();
  });
});

it("social_create_post makes a waiting draft and refuses a time that is none", async () => {
  const post = { companyId: "co-1", platform: "x", content: "Hello" };
  expect(await call("social_create_post", { ...post, scheduledAt: "soon" })).toMatchObject({ status: "FAILED", error: expect.stringContaining("ISO 8601") });
  expect(create).not.toHaveBeenCalled();
  await call("social_create_post", { ...post, scheduledAt: "2027-01-05T09:00:00Z" });
  expect(create.mock.calls[0]![0].data).toMatchObject({ status: "PENDING", scheduledAt: new Date("2027-01-05T09:00:00Z") });
});

it("no tool that writes a draft tells the model that something is scheduled or published by itself", () => {
  for (const name of ["schedule_content", "social_create_post"]) {
    expect(getTool(name)!.description).toMatch(/nothing publishes it/i);
    expect(getTool(name)!.description).not.toMatch(/\bschedule/i);
  }
});

it("email_send makes a waiting draft in every mode", async () => {
  for (const mode of ["send", "draft", undefined]) {
    await call("email_send", { companyId: "co-1", to: "a@example.invalid", subject: "Hello", body: "Hi", mode });
    expect(create.mock.lastCall![0].data.status).toBe("PENDING");
  }
});

it("every tool of the registry that creates a draft creates it as waiting", () => {
  const source = readFileSync(new URL("../registry.ts", import.meta.url), "utf8");
  const writes = source.split(/draft\.(?:create|update|updateMany|upsert)\(/).slice(1).map((rest) => rest.slice(0, rest.indexOf("});")));
  expect(writes.length).toBeGreaterThan(3);
  for (const write of writes) expect(write).not.toMatch(/APPROVED|PUBLISHED/);
});
