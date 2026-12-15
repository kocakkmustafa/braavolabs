import assert from "node:assert/strict";
import { test } from "node:test";
import { coverageRow, sourceFiles } from "./workspace-coverage.mjs";

const metrics = ["lines", "statements", "functions", "branches"];
const counts = (total, covered) => Object.fromEntries(metrics.map(m => [m, { total, covered }]));
const report = () => ({ total: counts(10, 7), used: counts(7, 7), unused: counts(3, 0) });

test("include unimported sources and exclude test code and declarations", () => {
  const files = [
    "src/index.ts", "src/unused.ts", "src/__tests__/helper.ts", "src/router.test.ts", "src/demo.spec.tsx",
    "src/ambient.d.ts", "dist/bundle.ts", "app/page.tsx", "components/Link.tsx", "middleware.ts",
  ];
  assert.deepEqual(sourceFiles("api", files), ["src/index.ts", "src/unused.ts"]);
  assert.deepEqual(sourceFiles("ui", files), ["app/page.tsx", "components/Link.tsx", "middleware.ts"]);
});

test("report percentages computed from counts including zero-hit files", () => {
  const data = report();
  for (const metric of ["functions", "branches"]) {
    data.unused[metric] = { total: 1, covered: 1 };
    data.total[metric] = { total: 8, covered: 8 };
  }
  assert.equal(coverageRow("api", ["used", "unused"], data), "| api | 2 | 1 | 7 / 10 | 70.00% |");
});

test("a missing source, unexpected report file or empty package fails", () => {
  for (const files of [[], ["used"], ["used", "unused", "extra"]]) {
    assert.throws(() => coverageRow("api", files, report()));
  }
});

test("a missing metric, zero denominator, bogus count or inconsistent total fails", () => {
  for (const metric of metrics) {
    for (const bad of [undefined, { total: 7, covered: 8 }, { total: 7, covered: 0.5 }, { total: 7, covered: -1 }]) {
      const data = report();
      data.used[metric] = bad;
      assert.throws(() => coverageRow("api", ["used", "unused"], data));
    }
    const stale = report();
    stale.total[metric].covered++;
    assert.throws(() => coverageRow("api", ["used", "unused"], stale));
    assert.throws(() => coverageRow("api", ["empty"], { empty: counts(0, 0), total: counts(0, 0) }));
  }
});
