// The worker of the test "the worker dies after the action" (computer-proposal.db.test.ts): it runs the
// agent's tool for real, and is killed the moment the action is done, before the step is saved.
import { PrismaClient } from "@prisma/client";
import { configureCredentialExecutor } from "../../../../lib/device-credential-store";
import { computerActionFor, type Asker } from "../../computer-proposal";

const asker = JSON.parse(process.env.WORKER_ASKER!) as Asker;
asker.attempt = new Date(asker.attempt);
const pairing = new PrismaClient({ datasourceUrl: process.env.TEST_PAIRING_DATABASE_URL, transactionOptions: { maxWait: 20_000, timeout: 30_000 } });
configureCredentialExecutor(work => pairing.$transaction(async tx => {
  await tx.$queryRaw`SELECT set_config('app.tenant_id', ${asker.tenantId}, true)`;
  return work(tx);
}));
const tool = computerActionFor(asker, JSON.parse(process.env.WORKER_SCOPE!));
void (async () => {
  const answer = await tool.handler(JSON.parse(process.env.WORKER_ACTION!));
  process.stdout.write(JSON.stringify(answer) + "\n", () => process.kill(process.pid, "SIGKILL"));
})();
