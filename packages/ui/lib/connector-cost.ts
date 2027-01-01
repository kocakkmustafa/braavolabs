// What an installed connector may cost (GET /marketplace/free-marks, PUT /marketplace/free-marks/:id).
export const CONNECTOR_COST_STATES = ["limited", "billed", "free", "unmarked"] as const;
export type ConnectorCostState = typeof CONNECTOR_COST_STATES[number];

export interface ConnectorCost {
  id: string; name: string; profile: string; accountRevision: string;
  state: ConnectorCostState; limitUsd: number | null;
  /** Not used now: the spending limit is on, and it has neither a limit of its own nor the mark. */
  closed: boolean;
}
export interface ConnectorCostView { asked: boolean; connectors: ConnectorCost[] }

/** The card lives inside the settings page: an answer of another shape must fail this card, not take the page down. */
export function parseConnectorCost(value: unknown): ConnectorCostView {
  const v = value as Partial<ConnectorCostView> | null | undefined;
  const known = typeof v?.asked === "boolean" && Array.isArray(v.connectors) && v.connectors.every(c =>
    [c?.id, c?.name, c?.profile, c?.accountRevision].every(s => typeof s === "string") && CONNECTOR_COST_STATES.includes(c.state)
    && typeof c.closed === "boolean" && (c.limitUsd === null || Number.isFinite(c.limitUsd)));
  if (!known) throw new Error("Unexpected connector cost answer");
  return v as ConnectorCostView;
}

/** What failed, as a message key; undefined = use the general failure text. */
export function connectorCostErrorKey(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === "CONNECTOR_CHANGED" ? "errChanged" : code === "CONNECTOR_COSTS_MONEY" ? "errCosts" : undefined;
}

/** 404: switched off on this server. 403: not an administrator. Either way there is nothing to show. */
export function connectorCostHidden(error: unknown): boolean {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return status === 404 || status === 403;
}
