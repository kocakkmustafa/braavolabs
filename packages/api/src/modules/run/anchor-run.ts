// Server-created approval anchor runs are never executable: `pr16_` paired
// step reviews (#705) and `pex_` execution-grant anchors (MOB-04 c). Resume,
// retry, redelivery and step gates refuse them; stop and expiry still apply.
export const executionAnchorPrefix = "pex_";
export const nonExecutableRun = (runId: string) => runId.startsWith("pr16_") || runId.startsWith(executionAnchorPrefix);
