import { AppError } from "../../middleware/error";
import { readSeats } from "./store";
import { teamSeatsEnabled } from "./settings";

/**
 * Starting work in a Team workspace needs a seat. Reading, exporting, deleting and managing seats never do.
 * Nobody is refused while the plan is not Team (other checks speak then) or while the bought number is unknown.
 */
export async function assertSeat(tenantId: string, userId: string): Promise<void> {
  if (!teamSeatsEnabled()) return;
  const { match, capacity } = await readSeats(tenantId);
  if (match.tier !== "TEAM" || capacity === null || match.active.includes(userId)) return;
  throw new AppError(403, "You need a seat in this team to start work. Ask a workspace admin for one.", undefined, "SEAT_REQUIRED");
}
