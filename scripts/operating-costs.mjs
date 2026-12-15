// BRA-071. Offline planning only. Never reads credentials, invoices or tenant data.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const fixed = {
  hosting: "API, web, workers, PostgreSQL and Redis",
  edge: "Domain, DNS and edge services",
  delivery: "Builds and artifact retention",
  subscriptions: "Other fixed service fees",
  other: "Additional monthly costs",
};
const meters = {
  backups: "Backup storage (GB-months)",
  egress: "Outbound data (GB)",
  mail: "Transactional messages",
  telemetry: "Monitoring events",
  sponsored: "Operator-funded inference units",
};
const entries = (labels, make) => Object.fromEntries(Object.keys(labels).map(key => [key, make(key)]));

export function template() {
  return {
    fixedUsd: entries(fixed, () => null),
    meters: entries(meters, () => ({ units: null, included: null, block: null, blockUsd: null })),
  };
}

function exactFields(value, shape, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== Object.keys(shape).length
    || !Object.keys(shape).every(key => Object.hasOwn(value, key))) {
    throw new Error(`Expected the template fields at ${path}`);
  }
}

function dollars(micros, digits = 6) {
  const raw = String(micros).padStart(digits + 1, "0");
  const fraction = raw.slice(-digits).replace(/0+$/, "").padEnd(2, "0");
  return raw.slice(0, -digits) + "." + fraction;
}

export function estimate(input) {
  const shape = template();
  exactFields(input, shape, "root");
  exactFields(input.fixedUsd, fixed, "fixedUsd");
  exactFields(input.meters, meters, "meters");
  const missing = [];
  let known = 0n;
  function parse(value, path, money = false) {
    if (value === null) {
      missing.push(path);
      return null;
    }
    if (money) {
      if (typeof value !== "string" || !/^(0|[1-9]\d{0,14})(\.\d{1,6})?$/.test(value)) {
        throw new Error(`Expected nonnegative USD with up to six decimals at ${path}`);
      }
      const [whole, fraction = ""] = value.split(".");
      return BigInt(whole + fraction.padEnd(6, "0"));
    }
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid count at ${path}`);
    return BigInt(value);
  }
  const fixedUsd = entries(fixed, key => {
    const amount = parse(input.fixedUsd[key], `fixedUsd.${key}`, true);
    if (amount === null) return null;
    known += amount;
    return dollars(amount);
  });
  const charges = entries(meters, key => {
    const line = input.meters[key];
    const path = `meters.${key}`;
    exactFields(line, shape.meters[key], path);
    const { units, included, block, blockUsd } = entries(line, field =>
      parse(line[field], `${path}.${field}`, field === "blockUsd"));
    if (block === 0n) throw new Error(`Expected a positive block at ${path}`);
    if ([units, included, block, blockUsd].includes(null)) return null;
    const blocks = units <= included ? 0n : (units - included + block - 1n) / block;
    known += blocks * blockUsd;
    return { blocks: String(blocks), usd: dollars(blocks * blockUsd) };
  });
  return {
    fixedUsd, meters: charges, missing, knownUsd: dollars(known),
    monthlyUsd: missing.length ? null : dollars(known),
    // Per 1,000 users: shift three places without rounding fractional micros.
    perUserUsd: missing.length ? null : dollars(known, 9),
  };
}

function render(report) {
  const rows = [
    "# Monthly operating cost scenario for 1,000 active users",
    "", "| Item | Billable blocks | USD |", "| --- | ---: | ---: |",
  ];
  for (const [key, label] of Object.entries(fixed)) {
    rows.push(`| ${label} | — | ${report.fixedUsd[key] ?? "unknown"} |`);
  }
  for (const [key, label] of Object.entries(meters)) {
    const charge = report.meters[key];
    rows.push(`| ${label} | ${charge?.blocks ?? "unknown"} | ${charge?.usd ?? "unknown"} |`);
  }
  if (report.missing.length) rows.push(`| Known subtotal | | ${report.knownUsd} |`);
  rows.push(`| Monthly total | | ${report.monthlyUsd ?? "unknown"} |`,
    `| Per active user | | ${report.perUserUsd ?? "unknown"} |`);
  if (report.missing.length) rows.push("", "Missing inputs", ...report.missing.map(path => "- " + path));
  return rows.join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length === 3 && process.argv[2] === "--template") {
    console.log(JSON.stringify(template(), null, 2));
  } else if (process.argv.length !== 2 || process.stdin.isTTY) {
    console.error("Use --template or pipe a completed JSON template to stdin.");
    process.exitCode = 1;
  } else {
    try {
      const report = estimate(JSON.parse(readFileSync(0, "utf8")));
      console.log(render(report));
      if (report.missing.length) process.exitCode = 2;
    } catch (error) {
      console.error(error instanceof SyntaxError ? "Invalid JSON input" : error.message);
      process.exitCode = 1;
    }
  }
}
