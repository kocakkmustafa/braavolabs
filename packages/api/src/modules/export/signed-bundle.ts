/**
 * EK3-06: a micro-app package that carries the registry's signature, and the one way to apply it.
 *
 * Export signs the exact text that is given out; the signature says "Braavolabs exported exactly this",
 * not "somebody reviewed it". Apply believes only that text: it creates a draft company whose agents hold
 * the tools the package declares and nothing else, and every connector tool the installer chooses has to
 * be one the package asked for. Behind SIGNED_BUNDLES (OFF, 404). See docs/signed-bundles.md.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../middleware/error";
import { classifyTool } from "../agent/tool-policy";
import { CONNECTOR_TOOL_NAME_PATTERN, MAX_TOOLS_PER_AGENT } from "../agent/tool-policy-config";
import { parseConnectorToolName } from "../marketplace/dynamic-tools";
import { isApproveBeforeStep, isMilestoneStep } from "../pipeline/milestone-evidence";
import { stepAgent } from "../pipeline/step-agent";
import { signedSkillPermissions } from "../skill-install/service";
import { prismaSkillInstallDeps } from "../skill-install/router";
import { currentRevocations } from "../skills-registry/skills.router";
import { maySign, publicKeyB64, registryKey, signCanonical, verifyCanonical } from "../skills-registry/signing";
import { microAppBundleSchema, type MicroAppBundle } from "../templates/micro-app-manifest";
import { assertSnapshotPublishable, materialiseTemplate, type CompanyTemplateSnapshot } from "../templates/templates.service";

export const signedBundlesEnabled = () => process.env.SIGNED_BUNDLES === "true";

export const BUNDLE_KIND = "micro-app-bundle";
export const MAX_SIGNED_BYTES = 256 * 1024;
const CLOCK_SKEW_MS = 5 * 60_000;

export interface SignedBundle { signedBundle: string; signature: string }

/** Per job of the manifest, per step name: who does it and when. The manifest itself carries the names only. */
type JobSteps = { agent: string; order: number }[][];

const notPortable = (why: string) => new AppError(409, why, undefined, "bundle_not_portable");

/** Refuses what the package would lose without a word: a limit, a check, a job, a step, or who does it. */
function stepsOf(manifest: MicroAppBundle, snapshot: CompanyTemplateSnapshot): JobSteps {
  if (snapshot.pipelines.some(p => (p.config as { playbookCap?: unknown } | null)?.playbookCap)) {
    throw notPortable("A playbook cannot be put into a signed package: its spending limit would be lost");
  }
  const jobs = snapshot.pipelines.map(p => p.steps as { agentRole: string; order: number; config?: unknown }[]);
  if (jobs.some(steps => steps.some(s => isApproveBeforeStep(s.config) || isMilestoneStep(s.config)))) {
    throw notPortable("A step with a milestone or an approval before its stage cannot be put into a signed package: the check would be lost");
  }
  if (jobs.length !== manifest.pipelines.length || jobs.some((steps, i) => steps.length !== manifest.pipelines[i].stepNames.length)) {
    throw notPortable("The company has more jobs or steps than a package can carry");
  }
  return jobs.map(steps => steps.map(({ agentRole, order }) => {
    const agent = stepAgent(snapshot.agents, agentRole);
    if (!agent) throw notPortable("A step names an agent that is not in the company");
    return { agent: agent.handle, order };
  }));
}

// What the command line refuses in a package (its src/permission-contract.ts, stricter than the manifest here).
const CLIENT_REFUSES = [
  /[\p{Cc}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u,
  /secret|password|credential|api[-_ ]?key|bearer|private[-_ ]?key|authorization|basic\s+\S+/i,
  /(?:token|passwd|cookie|sessionid|memory)\s*["']?\s*[:=]|[?&](?:token|key|secret|sig|signature|password)=/i,
  /[a-z]+:\/\/|\S@\S|\d{12}|-----BEGIN/i,
  /(?:^|[^a-z0-9])(?:sk|pk|rk)[-_]|(?:rk|sk|pk)_(?:live|test)_[a-z0-9]+/i,
  /AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|eyJ[0-9A-Za-z_-]{5,}|gh[pousr]_|github_pat_|xox[abprs]-|xapp-|whsec_/i,
  /(?<![a-z0-9])c[a-z0-9]{24}(?![a-z0-9])/,
  /[a-z0-9+/]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i,
];
const texts = (value: unknown): string[] =>
  typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(texts) : [];
function assertClientReads(manifest: MicroAppBundle): void {
  const ids = texts([
    manifest.agents.map(a => a.toolNames), manifest.connectorRequests,
    [...manifest.skillRequests, ...manifest.pluginRequests].map(r => [r.name, r.permissions]),
  ]);
  if (texts(manifest).some(v => CLIENT_REFUSES.some(p => p.test(v))) || ids.some(v => /^(?:token|passwd|cookie|sessionid)[.-]/i.test(v))) {
    throw notPortable("A name in the package looks like a secret or an address; rename it first");
  }
}

/**
 * Signs only what can be read and applied again. `kind`, and no name or hash at the top, keep this text from being
 * read as anything else the same key signs.
 */
export function signBundle(manifest: MicroAppBundle, snapshot: CompanyTemplateSnapshot, now = new Date()): SignedBundle {
  if (!maySign()) throw new AppError(503, "Package signing is not available");
  const steps = stepsOf(manifest, snapshot);
  assertClientReads(manifest);
  assertSnapshotPublishable(snapshotOf(manifest, steps));
  if (manifest.pluginRequests.length) throw notPortable("Packages with plugins cannot be applied");
  if (manifest.agents.some(a => a.toolNames.some(name => [null, "paid"].includes(classifyTool(name))))) {
    throw notPortable("An agent has a tool that no longer exists or that nobody can assign; remove it first");
  }
  const { text, signature } = signCanonical({
    version: 1, kind: BUNDLE_KIND, issuedAt: now.toISOString(), steps,
    manifest: JSON.parse(JSON.stringify(manifest)), // drops absent fields, which are no JSON
  });
  if (Buffer.byteLength(text) > MAX_SIGNED_BYTES) throw new AppError(413, "Manifest exceeds CLI size limit");
  return { signedBundle: text, signature };
}

const statement = z.strictObject({
  version: z.literal(1), kind: z.literal(BUNDLE_KIND), issuedAt: z.iso.datetime(), manifest: microAppBundleSchema,
  steps: z.array(z.array(z.strictObject({ agent: z.string().max(64), order: z.number() }))),
}).refine(({ manifest, steps }) => steps.length === manifest.pipelines.length && steps.every((job, i) =>
  job.length === manifest.pipelines[i].stepNames.length && job.every(s => manifest.agents.some(a => a.handle === s.agent))));

/** The package inside, only when this server's current key signed exactly this text. */
export function openBundle({ signedBundle, signature }: SignedBundle, now = Date.now()): { manifest: MicroAppBundle; steps: JobSteps } {
  const refused = () => new AppError(400, "The package signature is not valid");
  if (!maySign()) throw new AppError(503, "Package signing is not available");
  if (Buffer.byteLength(signedBundle) > MAX_SIGNED_BYTES) throw new AppError(413, "Manifest exceeds CLI size limit");
  if (!verifyCanonical(signedBundle, signature, publicKeyB64(registryKey()))) throw refused();
  try {
    const data = statement.parse(JSON.parse(signedBundle));
    if (Date.parse(data.issuedAt) <= now + CLOCK_SKEW_MS) return { manifest: data.manifest, steps: data.steps };
  } catch { /* refused below: never repeat what a package holds */ }
  throw refused();
}

const applyBody = z.strictObject({
  signedBundle: z.string().min(1),
  signature: z.string().max(200),
  confirm: z.literal(true),
  /** Which connector tools of THIS organization an agent of the package gets. Nothing is bound on its own. */
  bindings: z.array(z.strictObject({
    agent: z.string().max(64),
    tools: z.array(z.string().regex(CONNECTOR_TOOL_NAME_PATTERN)).min(1).max(MAX_TOOLS_PER_AGENT),
  })).max(50).default([]),
});

/** The installer's choice, refused as a whole when one tool lies outside what the package asked for. */
export function boundTools(manifest: MicroAppBundle, bindings: z.infer<typeof applyBody>["bindings"]): Record<string, string[]> {
  const out = new Map<string, string[]>();
  for (const { agent, tools } of bindings) {
    if (out.has(agent) || !manifest.agents.some(a => a.handle === agent)) throw new AppError(400, "Unknown or repeated agent in the bindings");
    for (const name of tools) {
      const tool = parseConnectorToolName(name);
      if (!tool || !manifest.connectorRequests.some(r => r.provider === tool.slug && r.scopes.includes(tool.remoteName))) {
        throw new AppError(403, "The package did not ask for this connector tool", undefined, "bundle_scope");
      }
    }
    out.set(agent, [...new Set(tools)]);
  }
  return Object.fromEntries(out);
}

/** Every skill the package names has to be released, signed, not revoked, and ask for no more than the package says. */
async function checkSkills(manifest: MicroAppBundle): Promise<void> {
  if (!manifest.skillRequests.length) return;
  const revocations = await currentRevocations();
  const key = publicKeyB64(registryKey()), { readVersion } = prismaSkillInstallDeps();
  for (const request of manifest.skillRequests) {
    const row = await readVersion(request.name, request.version);
    const signed = row && signedSkillPermissions(row, key, revocations);
    if (!signed) throw new AppError(409, "A skill of the package is not available in the registry", undefined, "bundle_skill");
    if (signed.permissions.some(p => !request.permissions.includes(p))) {
      throw new AppError(403, "A skill of the package needs more than the package declares", undefined, "bundle_scope");
    }
  }
}

/** Each step keeps its agent and its order, and is marked to ask first (enforced where STEP_APPROVAL_GATE is on). */
function snapshotOf(manifest: MicroAppBundle, steps: JobSteps) {
  // A step finds its agent by role or name, so the word has to mean this agent and no other.
  const wordFor = (handle: string) => {
    const agent = manifest.agents.find(a => a.handle === handle);
    const word = agent && [agent.role, agent.name].find(w => manifest.agents.filter(a => a.role === w || a.name === w).length === 1);
    if (!word) throw notPortable("Two agents have the same role and name; rename one first");
    return word;
  };
  return {
    name: manifest.name, description: null, primitives: [], memorySeeds: [],
    agents: manifest.agents.map(a => ({
      handle: a.handle, name: a.name, role: a.role, systemPrompt: "", model: a.model, maxTokens: a.maxTokens, tools: a.toolNames,
    })),
    pipelines: manifest.pipelines.map((p, job) => ({
      name: p.name, trigger: p.trigger, schedule: p.schedule, pipelineType: p.pipelineType,
      managerAgentHandle: p.managerAgentHandle, maxDelegationDepth: p.maxDelegationDepth, config: {},
      steps: p.stepNames.map((name, i) => ({ name, agentRole: wordFor(steps[job][i].agent), order: steps[job][i].order, config: { needsApproval: true } })),
    })),
  };
}

export async function applyBundle(actor: { tenantId: string; userId: string; role: string }, body: unknown) {
  const input = applyBody.safeParse(body);
  if (!input.success) throw new AppError(400, "Invalid package request");
  const { signedBundle, signature, bindings } = input.data;
  const { manifest, steps } = openBundle({ signedBundle, signature });
  // There is no registry for plugins: nothing could prove what one is.
  if (manifest.pluginRequests.length) throw new AppError(409, "Packages with plugins cannot be applied", undefined, "bundle_plugin");
  // An export never names a connector tool on an agent; a binding is the only way to one.
  if (manifest.agents.some(a => a.toolNames.some(name => name.toLowerCase().startsWith("mcp_")))) {
    throw new AppError(400, "The package names a connector tool on an agent");
  }
  const connectorTools = boundTools(manifest, bindings);
  await checkSkills(manifest);
  const snapshot = snapshotOf(manifest, steps);
  assertSnapshotPublishable(snapshot);
  const draft = await materialiseTemplate(null, actor.tenantId, snapshot, {
    bundle: {
      connectorTools,
      details: {
        sha256: createHash("sha256").update(signedBundle).digest("hex"), version: manifest.version,
        connectorTools: [...new Set(Object.values(connectorTools).flat())],
        skills: manifest.skillRequests.map(({ name, version }) => `${name}@${version}`),
      },
    },
  }, actor.userId, { role: actor.role });
  return {
    ...draft, status: "DRAFT" as const,
    // What the installer still has to do; a skill is installed on the computer, with its own approval.
    skills: manifest.skillRequests.map(({ name, version }) => ({ name, version })),
    unboundConnectors: manifest.connectorRequests.map(r => ({
      provider: r.provider,
      scopes: r.scopes.filter(s => !Object.values(connectorTools).flat().some(n => {
        const tool = parseConnectorToolName(n);
        return tool?.slug === r.provider && tool.remoteName === s;
      })),
    })).filter(r => r.scopes.length),
  };
}
