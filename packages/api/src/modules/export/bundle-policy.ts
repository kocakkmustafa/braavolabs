import { CONNECTOR_TOOL_NAME_PATTERN } from "../agent/tool-policy-config";
import { z } from "zod";
import { AppError } from "../../middleware/error";
import { microAppBundleSchema } from "../templates/micro-app-manifest";

const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const preview = z.strictObject({
  manifest: microAppBundleSchema,
  agentId: id,
  installationId: id,
  toolName: z.string().regex(CONNECTOR_TOOL_NAME_PATTERN),
});

// Evaluate one destination tool at a time. The manifest can only narrow the
// local policy. Neither a package nor this snapshot is a dispatch credential.
export async function previewBundleTool(
  actor: { tenantId: string; userId: string }, companyId: string, body: unknown,
) {
  const input = preview.safeParse(body);
  if (!input.success || !id.safeParse(companyId).success) throw new AppError(400, "Invalid bundle target");
  const { manifest, agentId, installationId, toolName } = input.data;
  const { parseConnectorToolName } = await import("../marketplace/dynamic-tools");
  const tool = parseConnectorToolName(toolName);
  const denied = { toolName, effective: "deny", previewOnly: true };
  if (!tool || !manifest.connectorRequests.some(request =>
    request.provider === tool.slug && request.scopes.includes(tool.remoteName))) return denied;

  const { readToolAuthority } = await import("../marketplace/tool-authority");
  try {
    const { effective } = await readToolAuthority(actor, { companyId, agentId, installationId, toolName });
    return { toolName, effective, previewOnly: true };
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 404) return denied;
    throw error;
  }
}
