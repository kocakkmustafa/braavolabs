/** SOH-08: which agent roles may read one entry. An owner looks at it, chooses and saves; the server keeps it (memory/role-limit.ts). */
import { exact } from "./shape";

const version = "memory-roles.v1";
/** `null` is every role of the workspace; a list is only these, and an empty one is no agent. */
export type Roles = readonly string[] | null;
export type RoleChange = { version: typeof version; companyId: string; confirmed: true; from: Roles; to: Roles };
export type RolePort = Readonly<{
  read(id: string, signal: AbortSignal): Promise<unknown>;
  change(id: string, body: RoleChange, signal: AbortSignal): Promise<unknown>;
}>;
/** `gone`: it is named in the limit and no agent has it now. */
export type RoleChoice = Readonly<{ role: string; gone: boolean }>;
export type RoleOutcome = "done" | "changed" | "failed";
export type RoleView =
  /** `open`: a choice that was sent, and what stands there now is not known yet. */
  | { state: "loading"; open?: true }
  | { state: "error"; open?: true; retry(): void }
  | { state: "shown"; roles: Roles; outcome?: RoleOutcome; choose(): void }
  | { state: "choosing"; roles: Roles; choices: readonly RoleChoice[]; save(to: Roles): void; cancel(): void };

const isRoles = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((role, n) => typeof role === "string" && !!role && (n === 0 || value[n - 1] < role));
/** Somebody is choosing, or their choice is not known to be kept: nobody can say yet for whom the entry is. */
export const undecided = (view: RoleView) => view.state === "choosing" || (view.state !== "shown" && !!view.open);
export const sameRoles = (a: Roles, b: Roles) => JSON.stringify(a) === JSON.stringify(b);

export function parseRoles(raw: unknown, id: string): { roles: Roles; choices: RoleChoice[] } {
  if (!exact(raw, ["version", "id", "roles", "companyRoles"]) || raw.version !== version || raw.id !== id ||
      (raw.roles !== null && !isRoles(raw.roles)) || !isRoles(raw.companyRoles)) throw new Error("Unexpected answer about roles");
  const { roles, companyRoles } = raw as { roles: string[] | null; companyRoles: string[] };
  const gone = (roles ?? []).filter(role => !companyRoles.includes(role));
  return { roles, choices: [...companyRoles.map(role => ({ role, gone: false })), ...gone.map(role => ({ role, gone: true }))] };
}

/** As in the editor: a state is good for one press, nothing is sent twice, and an answer that comes too late changes nothing. */
export function roleSetting({ companyId, id, port, valid, publish }: {
  companyId: string; id: string; port: RolePort; valid: () => boolean; publish: (view: RoleView) => void;
}) {
  const controller = new AbortController();
  const { signal } = controller;
  let view: RoleView = { state: "loading" };
  const show = (next: RoleView) => { view = next; publish(next); };
  const usable = (from: RoleView) => !signal.aborted && from === view && valid();

  async function run(from: RoleView | null, change?: { from: Roles; to: Roles }) {
    if (signal.aborted || !valid() || (from && from !== view)) return;
    const open = from && undecided(from) ? { open: true as const } : {};
    const busy: RoleView = { state: "loading", ...open };
    show(busy);
    let refused: RoleOutcome | undefined;
    if (change) {
      try {
        const answer = await port.change(id, { version, companyId, confirmed: true, ...change }, signal);
        if (!exact(answer, ["version", "id", "roles"]) || answer.version !== version || answer.id !== id || !sameRoles(answer.roles as Roles, change.to)) throw new Error("Unexpected answer to a choice of roles");
      } catch (error) {
        refused = (error as { status?: unknown } | null)?.status === 409 ? "changed" : "failed";
      }
      if (!usable(busy)) return;
    }
    // What is said comes from a new look: an answer can be lost and the choice still be there.
    try {
      const { roles, choices } = parseRoles(await port.read(id, signal), id);
      if (usable(busy)) show(shown(roles, choices, change && (sameRoles(roles, change.to) ? "done" : refused ?? "changed")));
    } catch {
      if (!usable(busy)) return;
      const failed: RoleView = { state: "error", ...open, retry: () => void run(failed) };
      show(failed);
    }
  }
  function shown(roles: Roles, choices: readonly RoleChoice[], outcome?: RoleOutcome): RoleView {
    const next: RoleView = { state: "shown", roles, ...(outcome ? { outcome } : {}), choose() {
      if (!usable(next)) return;
      const choosing: RoleView = { state: "choosing", roles, choices,
        cancel: () => { if (usable(choosing)) show(shown(roles, choices)); },
        save(to) {
          const wanted = to && choices.map(({ role }) => role).filter(role => to.includes(role)).sort();
          if (!sameRoles(wanted, roles)) void run(choosing, { from: roles, to: wanted });
        } };
      show(choosing);
    } };
    return next;
  }
  return { load: () => run(null), dispose: () => controller.abort() };
}
