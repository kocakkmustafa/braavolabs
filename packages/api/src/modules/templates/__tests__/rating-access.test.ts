import { expect, it, vi } from "vitest";
import { rateTemplate } from "../templates.service";

const db = vi.hoisted(() => ({
  current: vi.fn(), lock: vi.fn(), write: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({
  prisma: {
    companyTemplate: { findUnique: async () => ({ visibility: "PUBLIC", isApproved: true }) },
    templateInstall: { findFirst: async () => ({ id: "installed" }) },
  },
  tenantTx: (fn: (tx: unknown) => unknown) => fn({
    $queryRaw: db.lock,
    companyTemplate: { findUnique: db.current },
    templateRating: { upsert: db.write },
  }),
}));

it.each(["PRIVATE", "PUBLIC"])("blocks a rating withdrawn before lock (%s)", async visibility => {
  db.lock.mockImplementationOnce(async () => {
    db.current.mockResolvedValueOnce({ visibility, publisherTenantId: "publisher", isApproved: false });
    return [{ avg: 0, count: 0 }];
  });
  await expect(rateTemplate("tpl", "other", 4)).rejects.toMatchObject({ statusCode: 404 });
  expect(db.write).not.toHaveBeenCalled();
});
