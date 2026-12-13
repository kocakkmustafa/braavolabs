/** BRA-243 — which installed connector tools an agent may use: only those it lists by exact name. */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../../config/env", () => ({
  env: { DATABASE_URL: "postgresql://x", JWT_SECRET: "x".repeat(40), ENCRYPTION_KEY: "0".repeat(64), NODE_ENV: "test" },
}));
vi.mock("../../../lib/db", () => ({ prisma: {} }));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { selectAgentConnectorTools } from "../dynamic-tools";

const t = (name: string) => ({ name });

describe("selectAgentConnectorTools", () => {
  it("keeps exactly the listed names", () => {
    expect(selectAgentConnectorTools([t("mcp_x_read"), t("mcp_x_write")], ["mcp_x_read"])).toEqual([t("mcp_x_read")]);
  });

  it("is case sensitive: a listed lower-case name does not match an installed capitalised one", () => {
    expect(selectAgentConnectorTools([t("mcp_x_Read")], ["mcp_x_read"])).toEqual([]);
    expect(selectAgentConnectorTools([t("mcp_x_read")], ["mcp_x_Read"])).toEqual([]);
  });

  it.each([[null], [undefined], ["*"], ["mcp_x_read"], [{ 0: "mcp_x_read" }], [{ length: 1 }], [42], [true]])(
    "a tool list that is not an array (%j) selects nothing",
    (bad) => {
      expect(selectAgentConnectorTools([t("mcp_x_read")], bad)).toEqual([]);
    },
  );

  it("ignores non-string entries in the list", () => {
    expect(selectAgentConnectorTools([t("mcp_x_read")], [null, 1, {}, ["mcp_x_read"]])).toEqual([]);
  });

  it("wildcards and prefixes match nothing", () => {
    expect(selectAgentConnectorTools([t("mcp_x_read")], ["*", "mcp_*", "mcp_x_", "mcp_x_*"])).toEqual([]);
  });

  it("an empty catalogue or empty list yields nothing", () => {
    expect(selectAgentConnectorTools([], ["mcp_x_read"])).toEqual([]);
    expect(selectAgentConnectorTools([t("mcp_x_read")], [])).toEqual([]);
  });
});
