/** One row of the golden vectors: a hand-written input and what the schema makes of it. */
type Expect = "valid" | "invalid";
export interface ParseCase { name: string; input: unknown; expect: Expect; output?: unknown }
export interface RedactionCase { name: string; input: unknown; output: unknown }

export const json = (v: unknown) => JSON.parse(JSON.stringify(v));

/** Throws when a hand-written expectation disagrees with what the schema/function really does. */
export function expectSame(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(json(got)) !== JSON.stringify(json(want))) {
    throw new Error(`vector "${name}": hand-written expectation ${JSON.stringify(want)} but implementation gave ${JSON.stringify(got)}`);
  }
}

export function parseCase(schema: { safeParse(v: unknown): { success: boolean; data?: unknown } }, name: string, input: unknown, expect: Expect, want?: unknown): ParseCase {
  const r = schema.safeParse(input);
  if (r.success !== (expect === "valid")) {
    throw new Error(`vector "${name}": expected ${expect} but schema said ${r.success ? "valid" : "invalid"}`);
  }
  if (expect === "invalid") return { name, input, expect };
  if (want !== undefined) expectSame(name, r.data, want);
  return { name, input, expect, output: json(r.data) };
}
