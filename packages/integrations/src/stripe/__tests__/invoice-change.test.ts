import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { expect, it, vi } from "vitest";
import { getInvoiceChange } from "../billing";

it("reads the reason and every line of an invoice, over all pages (EK4-04)", async () => {
  const line = (id: string, quantity: number, amount: number) => ({ id, object: "line_item", price: { id: "p" }, quantity, amount, proration: true, ...(id === "l1" ? { period: { start: 1000, end: 2000 } } : {}) });
  const asked: string[] = [];
  const real = Stripe.createFetchHttpClient(async (url: URL | string) => {
    const { pathname, searchParams } = new URL(String(url));
    asked.push(pathname);
    const body = pathname.endsWith("/lines")
      ? { object: "list", url: pathname, has_more: !searchParams.has("starting_after"),
        data: searchParams.has("starting_after") ? [{ ...line("l2", 4, 1000), price: null }] : [line("l1", 2, -500)] }
      : { id: "in_1", object: "invoice", billing_reason: "subscription_update", subscription: "sub_1" };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.spyOn(Stripe, "createNodeHttpClient").mockReturnValue(real);
  expect(await getInvoiceChange({ secretKey: randomUUID(), webhookSecret: "" }, "in_1")).toEqual({
    reason: "subscription_update", subscriptionId: "sub_1",
    lines: [{ priceId: "p", quantity: 2, amount: -500, proration: true, periodEnd: 2000 }, { priceId: null, quantity: 4, amount: 1000, proration: true, periodEnd: null }],
  });
  expect(asked).toEqual(["/v1/invoices/in_1", "/v1/invoices/in_1/lines", "/v1/invoices/in_1/lines"]);
});
