import type { Prisma } from "@prisma/client";
import type { StoreEnvironment } from "../store-environment";

/**
 * BRA-253: record the store environment on an EXISTING subscription row, only
 * where it is still NULL (one atomic UPDATE; a stored value is never
 * overwritten and nothing is guessed). A mark only: the plan is untouched.
 * `environment` undefined (the store told us nothing) writes nothing.
 */
export async function stampStoreEnvironment(
  // structural: both the extended client and a tenantTx transaction client fit
  client: {
    mobileSubscription: {
      updateMany: (args: {
        where: Prisma.MobileSubscriptionWhereInput;
        data: Prisma.MobileSubscriptionUpdateManyMutationInput;
      }) => PromiseLike<unknown>;
    };
  },
  where: Prisma.MobileSubscriptionWhereInput,
  environment: StoreEnvironment | undefined,
): Promise<void> {
  if (environment === undefined) return;
  await client.mobileSubscription.updateMany({
    where: { AND: [where, { storeEnvironment: null }] },
    data: { storeEnvironment: environment },
  });
}
