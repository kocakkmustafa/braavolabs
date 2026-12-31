/**
 * EKP-10: the data of a company, fetched page by page and put together into files (api: modules/export/company-data.md).
 * One file usually; a big company gets several, so that the browser never holds everything at once. The team is a file of its
 * own, byte for byte as the server wrote it: the import compares it like that.
 */
const LISTS = ["runs", "runSteps", "memory", "contacts"] as const;
type List = (typeof LISTS)[number];
type Page = { exportedAt: string; company: { id: string; name: string }; page: number; list: List; items: unknown[]; workflows?: { teamFile: string | null }; nextCursor: string | null };

/** Characters of JSON in one file. */
const FILE_LIMIT = 50_000_000;
const WAITS = 6;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Another company, a page out of order or an answer of another shape must never end up in the file. */
function checked(value: unknown, companyId: string, expected: number, before: Page | null): Page {
  if (!record(value) || !record(value.company) || value.company.id !== companyId || typeof value.exportedAt !== "string" || value.page !== expected ||
      !LISTS.includes(value.list as List) || !Array.isArray(value.items) || (value.nextCursor !== null && typeof value.nextCursor !== "string") || value.nextCursor === "" ||
      (before && (value.exportedAt !== before.exportedAt || value.nextCursor === before.nextCursor || LISTS.indexOf(value.list as List) < LISTS.indexOf(before.list)))) {
    throw new Error("Unexpected company export");
  }
  // The first page says what became of the team: the text of its file, or null when no such file can hold it.
  if (expected === 1 && !(record(value.workflows) && (value.workflows.teamFile === null || (typeof value.workflows.teamFile === "string" && value.workflows.teamFile)))) {
    throw new Error("Unexpected company export");
  }
  return value as unknown as Page;
}

export type CompanyExportDeps = {
  companyId: string;
  /** null starts an export, a cursor goes on with it. */
  fetchPage: (cursor: string | null) => Promise<unknown>;
  save: (filename: string, text: string) => void;
  /** False once the person has left the page or signed out: nothing more is asked or saved. */
  current: () => boolean;
  onPage?: (page: number) => void;
  wait?: (ms: number) => Promise<void>;
  fileLimit?: number;
};

/** "done" when every page is in a file, "noTeam" when only the team is missing, "left" when the person left before the end. */
export async function exportCompanyData({ companyId, fetchPage, save, current, onPage, wait = ms => new Promise(done => setTimeout(done, ms)), fileLimit = FILE_LIMIT }: CompanyExportDeps): Promise<"done" | "noTeam" | "left"> {
  // The pages have a limit per minute. A long export waits for the next one instead of failing in the middle.
  const ask = async (cursor: string | null) => {
    for (let tries = 0; ; tries++) {
      try {
        return await fetchPage(cursor);
      } catch (err) {
        if (cursor === null || (err as { status?: unknown })?.status !== 429 || tries >= WAITS || !current()) throw err;
        await wait(15_000);
      }
    }
  };
  let last: Page | null = null;
  let part = 0;
  let size = 0;
  let lists: Partial<Record<List, unknown[]>> = {};
  let team: string | null = null;
  const flush = (page: Page, end: boolean) => {
    const name = `braavolabs-company-data-${page.exportedAt.replace(/[^0-9TZ-]/g, "-")}`;
    const teamName = team === null ? null : `${name}-team.json`;
    const file = { format: "braavo.company-data.v1", part: ++part, lastPart: end, exportedAt: page.exportedAt, company: page.company,
      ...(part === 1 ? { workflows: { teamFile: teamName } } : {}), ...lists };
    save(`${name}-part-${part}.json`, JSON.stringify(file, null, 2));
    if (part === 1 && team !== null && teamName) save(teamName, team);
    lists = {};
    size = 0;
  };
  for (let number = 1; ; number++) {
    if (!current()) return "left";
    onPage?.(number);
    const answer = await ask(last ? last.nextCursor : null);
    if (!current()) return "left";
    const page: Page = checked(answer, companyId, number, last);
    if (number === 1) team = page.workflows?.teamFile ?? null;
    const sizeOfPage = JSON.stringify(page.items).length;
    if (size && size + sizeOfPage > fileLimit) flush(page, false);
    (lists[page.list] ??= []).push(...page.items);
    size += sizeOfPage;
    if (page.nextCursor === null) {
      flush(page, true);
      return team === null ? "noTeam" : "done";
    }
    last = page;
  }
}
