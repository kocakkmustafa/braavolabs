/** APPROVALS_WAIT (default OFF, only "true", read when it is needed): a card waits until a person decides. */
export const approvalsWait = (env: NodeJS.ProcessEnv = process.env): boolean => env.APPROVALS_WAIT === "true";

/** The columns of a new waiting card. Switch OFF: none, the row is written as it always was. */
export const waitingColumns = (): { openEnded?: true } => (approvalsWait() ? { openEnded: true } : {});
