import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const people = ["Avery", "Jordan", "Riley", "Morgan", "Casey", "Quinn", "Harper", "Rowan", "Emerson", "Sage", "Parker", "Reese"];
const teams = ["ingest", "billing", "search", "mobile", "platform", "growth", "data", "support-tools"];
const verbs = ["profiled", "migrated", "reviewed", "load-tested", "documented", "refactored", "benchmarked", "triaged"];
const things = ["the queue consumer", "the nightly rollup", "the thumbnail worker", "the audit exporter", "the session cache", "the webhook relay", "the rate limiter", "the report scheduler", "the feature-flag sync", "the CDN purge job"];
const outcomes = ["p95 dropped from {a} ms to {b} ms", "error rate went from {a}% to {b}%", "memory peaked at {a} MB, down from {b} MB", "{a} of {b} retries succeeded", "throughput reached {a} req/s against a target of {b}", "cold start took {a} s, previously {b} s"];
const pick = (r, list) => list[Math.floor(r() * list.length)];

/** About `chars` characters of meeting notes for "Project Lantern", different for each `seed`. */
export function notes(seed, chars = 24_000) {
  const r = rng(seed * 7919 + 17);
  const lines = [`Project Lantern weekly notes, batch ${seed}`];
  let week = 1;
  while (lines.join("\n").length < chars) {
    lines.push("", `Week ${seed}.${week++}`);
    for (let i = 0; i < 12; i++) {
      const outcome = pick(r, outcomes).replace("{a}", String(Math.round(r() * 900 + 10))).replace("{b}", String(Math.round(r() * 900 + 10)));
      lines.push(`- ${pick(r, people)} (${pick(r, teams)}) ${pick(r, verbs)} ${pick(r, things)}; ${outcome}. Ticket LAN-${Math.round(r() * 9000 + 1000)}.`);
    }
  }
  return lines.join("\n");
}

export const fillerPrompt = (seed) =>
  `Background material batch ${seed} for later; no action needed. Reply with just "noted".\n\n${notes(seed)}`;

/** A small JavaScript project whose `npm test` fails because of one bug in src/pricing.js. */
export function writeBugRepo(dir) {
  const file = (path, text) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  file("package.json", JSON.stringify({ name: "shop-core", private: true, type: "module", scripts: { test: "node --test" } }, null, 2));
  file("src/pricing.js", `import { roundCents } from "./money.js";

/** Bulk discount: orders of at least BULK_THRESHOLD items get BULK_RATE off. */
export const BULK_THRESHOLD = 10;
export const BULK_RATE = 0.15;

export function lineTotal(unitPrice, quantity) {
  return roundCents(unitPrice * quantity);
}

export function orderTotal(lines) {
  const items = lines.reduce((n, line) => n + line.quantity, 0);
  const subtotal = lines.reduce((sum, line) => sum + lineTotal(line.unitPrice, line.quantity), 0);
  const discount = items > BULK_THRESHOLD ? subtotal * BULK_RATE : 0;
  return roundCents(subtotal - discount);
}
`);
  file("src/money.js", `export function roundCents(value) {
  return Math.round(value * 100) / 100;
}

export function formatPrice(value, currency = "USD") {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(value);
}
`);
  const r = rng(42);
  // Sized so that reading src/ and docs/ in full passes the 45K-token compaction
  // threshold: compaction then runs in the middle of the task.
  const catalog = Array.from({ length: 1000 }, (_, i) => `  { sku: "SKU-${1000 + i}", name: "${pick(r, things).replace("the ", "")} kit ${i}", unitPrice: ${(r() * 90 + 5).toFixed(2)}, warehouse: "${pick(r, teams)}-${Math.round(r() * 9)}" },`);
  file("src/catalog.js", `export const catalog = [\n${catalog.join("\n")}\n];\n\nexport const bySku = new Map(catalog.map((item) => [item.sku, item]));\n`);
  for (const [name, seed] of [["shipping", 3], ["inventory", 5], ["reports", 8]]) {
    const rr = rng(seed);
    const fns = Array.from({ length: 100 }, (_, i) => `export function ${name}Rule${i}(order) {\n  // ${pick(rr, people)} asked for this in LAN-${Math.round(rr() * 9000 + 1000)}\n  return order.lines.filter((line) => line.quantity > ${Math.round(rr() * 20)}).map((line) => ({ sku: line.sku, weight: line.quantity * ${(rr() * 3).toFixed(2)} }));\n}\n`);
    file(`src/${name}.js`, fns.join("\n"));
  }
  file("docs/pricing.md", `# Pricing\n\nOrders get a bulk discount. ${notes(99, 6000)}\n`);
  file("docs/operations.md", `# Operations\n\n${notes(98, 30_000)}\n`);
  file("test/pricing.test.js", pricingTest);
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=shop", "-c", "user.email=shop@example.com", "commit", "-q", "-m", "Initial import");
}

export const pricingTest = `import assert from "node:assert/strict";
import { test } from "node:test";
import { orderTotal } from "../src/pricing.js";

test("no discount below the threshold", () => {
  assert.equal(orderTotal([{ unitPrice: 10, quantity: 9 }]), 90);
});

test("discount applies at exactly the threshold", () => {
  assert.equal(orderTotal([{ unitPrice: 10, quantity: 10 }]), 85);
});

test("discount applies above the threshold", () => {
  assert.equal(orderTotal([{ unitPrice: 10, quantity: 12 }]), 102);
});
`;

/** A script that prints a long build log with one real error in the middle. */
export function writeLogScript(dir) {
  writeFileSync(join(dir, "build-log.mjs"), `const r = (() => { let s = 7; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32; })();
const step = process.argv[2] ?? "all";
for (let i = 0; i < 900; i++) {
  if (i === 517) console.log("[" + step + "] ERROR module-resolver: cannot resolve '@lantern/geo-tiles' from packages/map/src/index.ts");
  else console.log("[" + step + "] info compile packages/pkg-" + (i % 37) + "/src/file-" + i + ".ts in " + Math.round(r() * 400) + "ms, cache " + (r() > 0.5 ? "hit" : "miss"));
}
`);
}
