// BRA-455: the scope a person gives one step of a pipeline on their own computer. The server checks
// every part again (api: modules/run/computer-scope.ts); this only reads the form.
export interface ComputerScope { apps: string[]; window?: string; computerId?: string; /** The agent may also be shown these apps (docs/computer-look.md). */ look?: true }
/** Everything `definition` covers, to be read before it is allowed. Null: no agent fits the step. */
export interface StepReads { agent: string; role: string; instructions: string; tools: string[]; model: string; settings: string }
export interface ComputerScopes {
  /** Looking can be allowed at all: the server has it on. */
  looks?: true;
  computers: { computerId: string; enrolledAt: string }[];
  // `definition`: the step as this answer describes it, sent back when the person allows it.
  // `changed`: it is not the one they allowed before, so it permits nothing now.
  steps: { step: string; scope: ComputerScope | null; definition: string; changed: boolean; reads: StepReads | null }[];
}
export interface ScopeDraft { apps: string; window: string; computerId: string; look: boolean }

export const draftOf = (scope: ComputerScope | null): ScopeDraft =>
  ({ apps: scope?.apps.join(", ") ?? "", window: scope?.window ?? "", computerId: scope?.computerId ?? "", look: scope?.look ?? false });

/** Null: no scope the server would take. The window title is kept to the character. */
export function scopeOf(draft: ScopeDraft): ComputerScope | null {
  const apps = [...new Set(draft.apps.split(/[\s,;]+/).filter(Boolean))];
  if (!apps.length || apps.length > 20 || !apps.every(app => /^[A-Za-z0-9_.-]{1,200}$/.test(app)) || draft.window.length > 500) return null;
  return { apps, ...(draft.window ? { window: draft.window } : {}), ...(draft.computerId ? { computerId: draft.computerId } : {}), ...(draft.look ? { look: true } : {}) };
}
