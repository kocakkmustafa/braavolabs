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

// docs/computer-look.md, section 10: the agent's own look (not the click preview above), and an app it asks to have
// opened. No effects either: never dispatched, never stored work of a pipeline, answered by `POST /assignments/:id/seen`.
export const pictureKind = "computer.picture";
export const openKind = "computer.open";
const app = z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/);
export const sightSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal(pictureKind), app, number: z.number().int().min(1).max(100), provider: z.string().min(1).max(40) }),
  z.strictObject({ kind: z.literal(openKind), app }),
]);
export const isSight = (input: unknown) => [pictureKind, openKind].includes((input as { kind?: string } | null)?.kind ?? "");
