import { expect, it } from "vitest";
import { publicTranscript } from "../effect-input";

it("keeps the reasoning data of a model out of the public transcript", () => {
  const call = { id: "a", name: "web_search", argumentsJson: "{}" };
  const carry = { by: "KIMI/kimi-k3", message: { reasoning_content: "thoughts" } };
  const saved = (toolCalls: unknown[]) => ({ messages: [{ role: "assistant", content: "", toolCalls }] });
  expect(publicTranscript(saved([{ ...call, carry }, null]))).toEqual(saved([call, null]));
});
