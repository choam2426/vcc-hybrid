import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [source, destination] = process.argv.slice(2);
if (process.argv.length !== 4 || resolve(source) === resolve(destination)) {
  throw new Error("Usage: node scripts/extract-practice-results.mjs <source-run> <separate-output-directory>");
}
const reportFile = join(source, "report.json");
const report = JSON.parse(readFileSync(reportFile, "utf8"));
mkdirSync(destination, { recursive: true });
for (const { repeat, results, cases } of report.repeatReports) {
  const extracted = {
    repeat,
    results: Object.fromEntries(Object.entries(results).map(([arm, { score }]) => [arm, { score }])),
    cases: {},
  };
  for (const [caseId, { methods }] of Object.entries(cases)) {
    const path = join(source, `repeat-${repeat}`, caseId, "score-input.json");
    const input = JSON.parse(readFileSync(path, "utf8"));
    extracted.cases[caseId] = { methods: Object.fromEntries(Object.entries(methods).map(([arm, stats]) => {
      const { answers } = input[arm];
      if (!answers || !Number.isFinite(stats.score)) throw new Error(`Missing answers or score: ${path}, ${arm}`);
      return [arm, { answers, score: stats.score, probes: stats.probes, unanswered: stats.unanswered }];
    })) };
  }
  writeFileSync(join(destination, `repeat-${repeat}.json`), `${JSON.stringify(extracted, null, 2)}\n`);
}
copyFileSync(reportFile, join(destination, "report.json"));
