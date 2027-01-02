import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";
import { OverBudgetNotice } from "../components/OverBudgetNotice";

const messages = JSON.parse(readFileSync(new URL("../messages/en.json", import.meta.url), "utf8"));
const t = createTranslator({ locale: "en", messages, namespace: "app.dashboard.forecast" });
const draw = (limitsStopCalls?: boolean) => renderToStaticMarkup(<OverBudgetNotice limitsStopCalls={limitsStopCalls} t={t} />);

describe("the notice over a forecast above the budget", () => {
  it("says that the budget does not stop runs only when the server says so", () => {
    expect(draw(false)).toContain("The budget does not stop your runs.");
  });

  it("says only the forecast when limits stop calls, or when the server does not say", () => {
    for (const limitsStopCalls of [true, undefined]) {
      const html = draw(limitsStopCalls);
      expect(html).toContain("spending goes over your budget.");
      expect(html).not.toContain("does not stop");
    }
  });
});
