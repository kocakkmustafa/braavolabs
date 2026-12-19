import { AppError } from "../../middleware/error";
import { portableSnapshot } from "./portable-snapshot";

const limit = 512 * 1024;
const invalid = () => new AppError(400, "Invalid team file");

function project(value: unknown): ReturnType<typeof portableSnapshot> {
  const snapshot = portableSnapshot(value);
  if (snapshot.pipelines.some(p => p.trigger === "SCHEDULED" && !p.schedule) ||
      snapshot.agents.some(a => a.maxTokens > 2147483647)) throw invalid();
  return {
    ...snapshot,
    description: null,
    pipelines: snapshot.pipelines.map(p => ({ ...p, description: undefined })),
    agents: snapshot.agents.map(agent => ({ ...agent, tools: [] })),
  };
}

// v1 is a byte-preserving archive of the portable definition only.
// Re-encoding also catches duplicate keys, unknown fields, lossy number
// conversions and attempts to smuggle settings through stripped properties.
export function encodeTeamFile(value: unknown) {
  const file = JSON.stringify({ format: "braavo.team.v1", snapshot: project(value) });
  if (Buffer.byteLength(file) > limit) throw invalid();
  return file;
}

export function decodeTeamFile(file: string) {
  if (typeof file !== "string" || Buffer.byteLength(file) > limit) throw invalid();
  try {
    const snapshot = project(JSON.parse(file).snapshot);
    if (encodeTeamFile(snapshot) === file) return snapshot;
  } catch {
    // Never include parser excerpts or rejected values in the receipt.
  }
  throw invalid();
}
