import { AppError } from "../../middleware/error";
import { loadSeats, readSeats, type SeatState, type Tx } from "./store";
import { teamSeatsEnabled } from "./settings";

export const maySit = ({ match, capacity }: SeatState, userId: string) =>
  match.tier !== "TEAM" || capacity === null || match.active.includes(userId);

const refused = (to: string) =>
  new AppError(403, `You need a seat in this team to ${to}. Ask a workspace admin for one.`, undefined, "SEAT_REQUIRED");

/**
 * Starting work in a Team workspace needs a seat. Reading, exporting, deleting and managing seats never do.
 * Nobody is refused while the plan is not Team (other checks speak then) or while the bought number is unknown.
 * `tx`: inside the caller's tenant transaction, so that a refusal undoes it.
 */
export async function assertSeat(tenantId: string, userId: string, tx?: Tx): Promise<void> {
  if (!teamSeatsEnabled()) return;
  if (maySit(await (tx ? loadSeats(tx, tenantId) : readSeats(tenantId)), userId)) return;
  throw refused("start work");
}

type Person = { tenantId: string; userId: string };
type Automation = { trigger?: string; enabled?: boolean };

/**
 * The one rule for work that starts by itself: who sets it up, and whose computer it may use, has a seat. Asked when
 * the schedule or trigger is saved, when a step of it is allowed to ask for actions on somebody's computer, and again
 * for that person at every scheduled run. Switched off or started by hand needs none here.
 */
export async function mayAutomate(who: Person, { trigger, enabled }: Automation, tx?: Tx): Promise<boolean> {
  if (!teamSeatsEnabled() || enabled === false || (trigger ?? "MANUAL") === "MANUAL") return true;
  return maySit(await (tx ? loadSeats(tx, who.tenantId) : readSeats(who.tenantId)), who.userId);
}

/**
 * The same rule at the moment a run uses somebody's computer: a run that began by itself (parked and approved later, or
 * retried, too) needs a seat for that person now, whatever held when it began. Started by hand needs none here.
 */
export async function mayRunUseComputer(who: Person, runId: string, tx: Tx): Promise<boolean> {
  if (!teamSeatsEnabled()) return true;
  const run = await tx.run.findFirst({ where: { id: runId, tenantId: who.tenantId }, select: { trigger: true } });
  return mayAutomate(who, { trigger: run?.trigger === "manual" ? "MANUAL" : "SCHEDULED" }, tx);
}

export async function assertSeatToAutomate(who: Person, after: Automation): Promise<void> {
  if (!await mayAutomate(who, after)) throw refused("start work");
}

/** Inside the caller's tenant transaction. Also for a schedule that is switched off: the permission would wait in it. */
export async function assertSeatToLendComputer(who: Person, trigger: string, tx: Tx): Promise<void> {
  if (!await mayAutomate(who, { trigger }, tx)) throw refused("let a step that starts by itself use your computer");
}
