import { z } from "zod";
import { CONNECTOR_TOOL_NAME_PATTERN } from "../agent/tool-policy-config";

export const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
export const query = z.strictObject({
  companyId: id, agentId: id, installationId: id, toolName: z.string().regex(CONNECTOR_TOOL_NAME_PATTERN),
});
export const issuerTarget = query.extend({ tenantId: id, accountId: id });
