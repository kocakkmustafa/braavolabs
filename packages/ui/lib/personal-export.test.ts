import { afterEach, expect, it, vi } from "vitest";
import { api } from "./api";
import { prepareExportPart } from "./personal-export";

vi.mock("./store", () => ({
  captureAuthSession: () => ({ token: "fixture" }),
  isAuthSessionCurrent: () => true,
}));

afterEach(() => vi.unstubAllGlobals());

it("requests one personal export page at a time, with the continuation only in the POST body", async () => {
  const request = vi.fn().mockImplementation(async () => Response.json({}));
  vi.stubGlobal("fetch", request);
  await api.users.exportMyData("fixture", null);
  expect(request).toHaveBeenCalledTimes(1);
  const [firstUrl, first] = request.mock.calls[0];
  expect(firstUrl).toMatch(/\/users\/me\/export\?paged=1&chats=1$/);
  expect(first.method ?? "GET").toBe("GET");
  expect(first.body).toBeUndefined();
  expect(first.cache).toBe("no-store");
  expect(first.redirect).toBe("error");

  const cursor = "fixture+/=";
  await api.users.exportMyData("fixture", cursor);
  expect(request).toHaveBeenCalledTimes(2);
  const [nextUrl, next] = request.mock.calls[1];
  expect(nextUrl).toMatch(/\/users\/me\/export\/page$/);
  expect(JSON.stringify([nextUrl, next.headers])).not.toContain(cursor);
  expect(next).toMatchObject({ method: "POST", cache: "no-store", redirect: "error", body: JSON.stringify({ cursor }) });
});

const owner = {
  profile: { id: "owner" }, tenant: { id: "tenant" }, subscription: { storeSubscriptions: [] },
  exportedAt: "2026-01-01T00:00:00Z", notificationPreferences: null, skillPublisher: null,
  companyMemberships: [], approvalDecisions: [], devices: [], ownedRuns: [], activity: [],
};
const last = { perList: 1000, page: 2, truncatedLists: [], nextCursor: null };
it.each([
  { ...owner, profile: { id: "other" }, exportLimits: last },
  { ...owner, tenant: { id: "other" }, exportLimits: last },
  { ...owner, exportLimits: { ...last, page: 1 } },
  { ...owner, exportLimits: { ...last, truncatedLists: ["activity"] } },
  { ...owner, exportLimits: { ...last, nextCursor: "unexpected" } },
  { ...owner, exportLimits: { ...last, nextCursor: "same", truncatedLists: ["activity"] } },
  { ...owner, exportLimits: { truncatedLists: [] } },
  owner,
])("rejects a mismatched owner, page or continuation (case %#)", data => {
  expect(() => prepareExportPart(data, "owner", "tenant",
    { status: "more", page: 1, cursor: "same", stamp: "fixture" })).toThrow();
});

const first = { ...last, page: 1 };
it.each([
  { companyMemberships: undefined }, { ownedRuns: null }, { devices: "missing" },
  { approvalDecisions: {} }, { activity: new Array(1001) }, { subscription: {} },
  { exportLimits: { ...first, perList: 1 } },
  { exportLimits: { ...first, truncatedLists: [null], nextCursor: "test" } },
  { exportLimits: { ...first, truncatedLists: ["unknown"], nextCursor: "test" } },
])("rejects malformed lists and metadata (case %#)", fields => {
  expect(() => prepareExportPart({ ...owner, exportLimits: first, ...fields }, "owner", "tenant", null)).toThrow();
});

it("takes the chat lists when the server sends them, and only as lists of the part", () => {
  const first = { perList: 1000, page: 1, truncatedLists: [], nextCursor: null };
  const chats = { chatMessages: [{ content: "Synthetic" }], runInstructions: [] };
  expect(prepareExportPart({ ...owner, ...chats, exportLimits: first }, "owner", "tenant", null).payload).toMatchObject(chats);
  const more = { ...first, truncatedLists: ["chatMessages"], nextCursor: "next" };
  expect(prepareExportPart({ ...owner, ...chats, exportLimits: more }, "owner", "tenant", null).progress).toMatchObject({ status: "more", cursor: "next" });
  for (const wrong of [{ ...owner, chatMessages: "text", exportLimits: first }, { ...owner, runInstructions: Array(1001).fill({}), exportLimits: first },
    // A list that goes on but is not in the part would be lost without a word.
    { ...owner, exportLimits: more }]) expect(() => prepareExportPart(wrong, "owner", "tenant", null)).toThrow();
});
