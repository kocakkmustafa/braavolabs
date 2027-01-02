/**
 * Shared work contract, the part that screens read: limit reached, project, session, agent, connection, computer.
 * The source is `packages/braavo-core/src/relay-protocol.ts`; `work-parity.test.ts` compares this copy with its
 * vectors. Nothing uses these types yet. Units and rules: `packages/api/src/modules/relay/work-contract.md`.
 */
export const LIMIT_KINDS = ["turns", "time", "money", "output", "context"] as const;
export type LimitKind = (typeof LIMIT_KINDS)[number];

export const LIMIT_SCOPES = ["step", "run", "chat", "agent", "company"] as const;
export type LimitScope = (typeof LIMIT_SCOPES)[number];

/** Stands beside the state of a run, step or chat. Never a state of its own. */
export interface WorkStop {
  reason: "limit-reached";
  limit: LimitKind;
  scope: LimitScope;
  /** turns; milliseconds; millionths of a US dollar; tokens (output, context). null: not known. */
  limitValue: number | null;
  used: number | null;
  kept: {
    /** null: it cannot go on, only start anew. */
    checkpointId: string | null;
    finishedSteps: number;
    finishedTurns: number;
    partialAnswer: boolean;
  };
  /** ISO 8601 */
  stoppedAt: string;
}

export interface WorkProject {
  id: string;
  name: string;
  companyId: string | null;
  /** The computer that holds its files. null: none. */
  computerId: string | null;
  archived: boolean;
  updatedAt: string;
}

export const WORK_SESSION_KINDS = ["chat", "code", "run"] as const;
export const WORK_SESSION_STATES = ["running", "waiting", "idle", "ended"] as const;
export interface WorkSession {
  id: string;
  kind: (typeof WORK_SESSION_KINDS)[number];
  title: string | null;
  projectId: string | null;
  agentId: string | null;
  /** Set for kind "run" only. */
  runId: string | null;
  /** The computer that does the work. null: the server. */
  computerId: string | null;
  /** `PROVIDER/model` */
  model: string | null;
  state: (typeof WORK_SESSION_STATES)[number];
  stop: WorkStop | null;
  updatedAt: string;
}

export const WORK_AGENT_EFFORTS = ["none", "low", "medium", "high", "max"] as const;
export const WORK_AGENT_STATUSES = ["idle", "running", "waiting", "error", "paused"] as const;
export interface WorkAgent {
  id: string;
  companyId: string;
  name: string;
  role: string;
  managerId: string | null;
  model: string | null;
  effort: (typeof WORK_AGENT_EFFORTS)[number] | null;
  status: (typeof WORK_AGENT_STATUSES)[number];
}

export const CONNECTION_KINDS = ["model", "tool", "automation"] as const;
export const CONNECTION_STATES = ["pending", "ready", "expired", "error", "off"] as const;
export const CONNECTION_KEY_PLACES = ["server", "computer", "phone", "none"] as const;
export const CONNECTION_BILLING = ["free", "paid", "unknown"] as const;
export interface WorkConnection {
  id: string;
  companyId: string | null;
  kind: (typeof CONNECTION_KINDS)[number];
  provider: string;
  label: string | null;
  state: (typeof CONNECTION_STATES)[number];
  keyPlace: (typeof CONNECTION_KEY_PLACES)[number];
  /** `unknown` is handled like `paid`. */
  billing: (typeof CONNECTION_BILLING)[number];
}

export const COMPUTER_STATES = ["online", "offline", "unknown"] as const;
export const COMPUTER_SURFACES = ["desktop", "cli"] as const;
export interface WorkComputer {
  id: string;
  name: string;
  surface: (typeof COMPUTER_SURFACES)[number];
  state: (typeof COMPUTER_STATES)[number];
  lastSeenAt: string | null;
}
