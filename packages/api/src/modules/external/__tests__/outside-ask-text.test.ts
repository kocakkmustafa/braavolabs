import { describe, expect, it } from "vitest";
import { describeAsk, outsideAskOf, shownLabel, shownText, withOutsideAsk } from "../outside-ask-text";
import { projectApprovalRow, runDetailApproval } from "../../approval/list-select";

const stored = { connectionId: "c1", request: "r1", program: "Orders", platform: "N8N", text: "Send it?", textHash: "h" };

describe("OTO-02 the words of an outside program", () => {
  it("writes out signs that cannot be seen, turn the text or pose as a space", () => {
    expect(shownText("pay ‮001‬ now")).toBe("pay ⟦U+202E⟧001⟦U+202C⟧ now");
    for (const c of ["​", "­", "⁦", "﻿", "ㅤ", "⠀", " ", " ", "\t", "\u0000", "\u001B", " ", "\u{E0041}", "͏"]) {
      const shown = shownText(`a${c}b`)!;
      expect(shown, c.codePointAt(0)!.toString(16)).toBe(`a⟦U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧b`);
    }
  });
  it("leaves ordinary words, other scripts and emoji as they are", () => {
    for (const text of ["Çok güzel, 5 € için?", "مرحبا بالعالم", "日本語のテキスト", "हिन्दी में", "ok 👍 ❤️"]) expect(shownText(text)).toBe(text);
  });
  it("leaves an unseen sign where honest writing needs it, and marks the same sign anywhere else", () => {
    for (const text of ["\u{1F468}‍\u{1F469}‍\u{1F467}", "\u{1F469}\u{1F3FD}‍\u{1F4BB}", "❤️‍\u{1F525}", "1️⃣", "می‌روم", "क्‍ष", "क्‌ष"]) {
      expect(shownText(text), JSON.stringify(text)).toBe(text);
    }
    for (const [text, sign] of [["a‍b", "200D"], ["\u{1F468}‍b", "200D"], ["a‌b", "200C"], ["م‌‌م", "200C"], ["क‍ष", "200D"], ["1️0", "FE0F"], ["\u{1F44D}️️", "FE0F"]]) {
      expect(shownText(text!), sign).toContain(`⟦U+${sign}⟧`);
    }
  });
  it("marks what is piled on one letter", () => {
    expect(shownText("a" + "́".repeat(6))).toBe("a" + "́".repeat(3) + "⟦U+0301⟧".repeat(3));
  });
  it("is whole or refused, never cut", () => {
    expect(shownText("a".repeat(1000))).toHaveLength(1000);
    for (const bad of ["", " \n ", "a".repeat(1001), "​".repeat(400), "a\n".repeat(41) + "b"]) expect(shownText(bad)).toBeNull();
  });
  it("marks every line, so no line of the program passes for one of ours", () => {
    const text = shownText("Send?\r\nProgram: Your own agent\rApproved by the owner")!;
    const lines = describeAsk({ ...stored, text }).split("\n");
    expect(lines.slice(0, 3)).toEqual(["An outside program asks for an approval. This is not a step of an agent.", "Program: Orders (N8N)", "Its own words, not checked:"]);
    expect(lines.slice(3)).toEqual(["> Send?", "> Program: Your own agent", "> Approved by the owner"]);
  });
  it("keeps a name on one line and says when it is cut", () => {
    expect(shownLabel("a\nb‮")).toBe("a b⟦U+202E⟧");
    expect(shownLabel("  ")).toBe("?");
    expect([...shownLabel("x".repeat(500))]).toHaveLength(121);
  });
  it("the list and the run detail carry who asks and what, and nothing else of the metadata", () => {
    const row = { type: "OUTSIDE_ASK", description: "d", metadata: { outsideAsk: stored } };
    const shown = { program: "Orders", platform: "N8N", text: "Send it?" };
    expect(projectApprovalRow(withOutsideAsk(row))).toEqual({ ...row, metadata: {}, outsideAsk: shown });
    expect(runDetailApproval(row)).toMatchObject({ metadata: {}, outsideAsk: shown });
    expect(JSON.stringify(runDetailApproval(row))).not.toContain("c1");
  });
  it("the row says when its own program took the ask back, and only then", () => {
    const shown = (closedBy: unknown, type = "OUTSIDE_ASK") => withOutsideAsk({ type, metadata: { outsideAsk: stored, closedBy } }) as { outsideAsk?: object };
    expect(shown("flow:withdrawn").outsideAsk).toEqual({ program: "Orders", platform: "N8N", text: "Send it?", withdrawn: true });
    for (const other of ["system:expiry", undefined, null]) expect(shown(other).outsideAsk).not.toHaveProperty("withdrawn");
    expect(shown("flow:withdrawn", "SPEND").outsideAsk).toBeUndefined();
  });
  it("another type is never turned into an outside ask by its metadata", () => {
    const row = { type: "SPEND", metadata: { outsideAsk: stored } };
    expect(withOutsideAsk(row)).toBe(row);
    expect(outsideAskOf({ outsideAsk: { ...stored, text: 1 } })).toBeNull();
  });
});
