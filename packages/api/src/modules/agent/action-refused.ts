/**
 * RUN_TASK_EFFECTS: the platform did not let a step's action start, or does not know whether an earlier one happened. The step ends
 * FAILED with this text: the model may write a closing answer, but the work the step was asked for is not done.
 */
export class ActionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionRefusedError";
  }
}

/** `later`: the run was only waiting, so the call may be asked for again. */
export type Refusal = "refused" | "later";
