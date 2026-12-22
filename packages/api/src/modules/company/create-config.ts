/**
 * ENT-07 c (gap 2) — which `config` keys a new company may be created with.
 *
 * `Company.config` also holds server-written authority: `webhookSecret`, `intakeSources` (source
 * grants) and `providerSignatures`. Those are written only by their ADMIN routes, never seeded by
 * the person (or the model output, in the builder) that creates the company. Allowlist, so a new
 * server-written key is refused here by default; other keys are dropped silently, like in
 * PATCH /companies/:id.
 */
import { AUTO_SELECTION_CONFIG_KEY, MODE_CONFIG_KEY } from "./model-mode-settings";
import { PUBLIC_CONFIG_KEYS } from "./redact";

const CREATE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  ...PUBLIC_CONFIG_KEYS, MODE_CONFIG_KEY, AUTO_SELECTION_CONFIG_KEY,
  // Kept as before: dropping a budget silently would remove a limit the creator asked for.
  "monthlyBudgetUsd",
]);

export function companyCreateConfig(config: unknown): Record<string, unknown> {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return {};
  return Object.fromEntries(Object.entries(config).filter(([k]) => CREATE_CONFIG_KEYS.has(k)));
}
