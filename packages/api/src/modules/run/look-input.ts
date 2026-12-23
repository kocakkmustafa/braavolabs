import { z } from "zod";

// BRA-455 BIL-02: the input of the step that waits for a computer's picture before a click
// (click-request.ts). It is no effect: it is never dispatched and nothing is done under it.
export const lookKind = "computer.look";
export const lookSchema = z.strictObject({
  kind: z.literal(lookKind),
  app: z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/),
  x: z.number().int().nonnegative().max(65_535),
  y: z.number().int().nonnegative().max(65_535),
});
