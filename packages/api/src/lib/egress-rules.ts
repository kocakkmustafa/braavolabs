// BRA-504 / ONY-09. The single source of guarded external access rules.
//
// Rules are server-owned code. No connector registration, installation,
// audience, manifest, tool argument, tenant setting or model output can add,
// widen or alias one. A guarded request matches a rule only by the exact
// canonical URL, method and purpose; nothing is normalized on the way in.
//
// `providerProof` keeps real provider coverage separate from this table: a rule
// says where a guarded call may go, never that the provider behind it was
// verified live. Every rule is "none" until a dated live proof exists outside
// this code (see egress-rules.md).

export type EgressPurpose = "identity" | "probe" | "mcp";

export interface EgressRule {
  readonly id: string;
  readonly provider: "github";
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly purposes: readonly EgressPurpose[];
  readonly host: string;
  readonly port: number;
  readonly providerProof: "none";
}

/** Validates one rule. Exported only so the load-time checks are testable. */
export function defineEgressRule(spec: Omit<EgressRule, "host" | "port">): EgressRule {
  const url = new URL(spec.url);
  // Canonical, credential-free HTTPS only, so an exact string match is the
  // whole decision and the socket target equals the rule.
  if (url.href !== spec.url || url.protocol !== "https:" || url.username || url.password ||
      /[?#]/.test(spec.url) || url.port !== "" || spec.purposes.length === 0) {
    throw new Error(`Invalid egress rule ${spec.id}`);
  }
  return Object.freeze({ ...spec, purposes: Object.freeze([...spec.purposes]), host: url.hostname, port: 443 });
}

const RULES: readonly EgressRule[] = Object.freeze([
  defineEgressRule({
    id: "github.identity", provider: "github", url: "https://api.github.com/user",
    method: "GET", purposes: ["identity"], providerProof: "none",
  }),
  defineEgressRule({
    id: "github.mcp", provider: "github", url: "https://api.githubcopilot.com/mcp/",
    method: "POST", purposes: ["probe", "mcp"], providerProof: "none",
  }),
]);

if (new Set(RULES.map(r => r.id)).size !== RULES.length ||
    new Set(RULES.map(r => `${r.method} ${r.url}`)).size !== RULES.length) {
  throw new Error("Duplicate egress rule");
}

export function egressRules(): readonly EgressRule[] {
  return RULES;
}

export function egressRuleById(id: string): EgressRule {
  const found = RULES.find(r => r.id === id);
  if (!found) throw new Error(`Unknown egress rule ${id}`);
  return found;
}

/** Exact match only. Undefined means the guarded request is denied. */
export function egressRuleFor(purpose: EgressPurpose, target: unknown, method: unknown): EgressRule | undefined {
  if (typeof target !== "string" || typeof method !== "string") return undefined;
  return RULES.find(r => r.url === target && r.method === method && r.purposes.includes(purpose));
}
