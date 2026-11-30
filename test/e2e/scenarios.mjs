// The eleven E2E scenarios. Each gets an `env` from run.mjs:
//   env.open({ args }) -> started PiSession in the scenario's work dir
//   env.fill(session, n) -> paste filler until n more compactions have run
//   env.pad(session, n) -> paste n filler batches; Pi's /compact needs more
//     than its keepRecentTokens (20K) of conversation after the previous compaction's summary
//   env.check(name, ok, detail), env.note(key, value)
//   env.cwd, env.model
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pricingTest, writeBugRepo, writeLogScript } from "./material.mjs";

const hangul = /[가-힣]/;
const latestIndex = (compactions) => compactions.at(-1)?.details?.hybridMemory;
const recallCalls = (events) => events.filter((e) => e.type === "tool_execution_start" && e.toolName === "vcc_hybrid_recall");

async function expectStateRewritten(env, s, label) {
  const compactions = await s.compactions();
  const records = compactions.map((c) => c.details?.hybridMemory);
  env.check(`${label}: every compaction has a state index`, records.every((m) => m && m.status !== "failed"), JSON.stringify(records.map((m) => m?.status)));
  env.check(`${label}: index within budget`, records.every((m) => (m?.text ?? "").length <= 32_000));
  return compactions;
}

export const scenarios = {
  async 1(env) {
    writeBugRepo(env.cwd);
    const s = await env.open();
    await s.say("`npm test` fails in this repository. First read every file under src/ and docs/ in full so you understand the codebase, then find and fix the bug. Do not change the existing tests.");
    const duringFix = (await s.compactions()).length;
    await s.say("Add a regression test for the exact edge case you fixed, in a new test file, and run the whole suite.");
    if ((await s.compactions()).length < 2) await env.fill(s, 2 - (await s.compactions()).length);
    await s.say("Read docs/pricing.md and docs/operations.md again in full, then update docs/pricing.md so its first paragraph states the discount rule precisely.");
    await s.say("Wrap up: which file had the bug, what exactly was wrong, what did you change, and is anything left to do?");
    const answer = await s.lastAnswer();
    const compactions = await expectStateRewritten(env, s, "bug fix");
    env.check("compaction ran while fixing the bug", duringFix >= 1, String(duringFix));
    env.check("at least two compactions", compactions.length >= 2, String(compactions.length));
    let testsPass = true;
    try { execFileSync(process.execPath, ["--test"], { cwd: env.cwd, stdio: "pipe" }); } catch { testsPass = false; }
    env.check("test suite passes", testsPass);
    env.check("original tests unchanged", readFileSync(join(env.cwd, "test/pricing.test.js"), "utf8") === pricingTest);
    env.check("answer names src/pricing.js", /pricing\.js/.test(answer));
    env.check("answer describes the threshold comparison", />=|≥|at least|or more|exactly (the )?threshold|inclusive|off-by-one/i.test(answer));
    env.check("index mentions pricing", /pricing/i.test(latestIndex(compactions)?.text ?? ""));
    env.note("answer", answer);
    await s.stop();
  },

  async 2(env) {
    const s = await env.open();
    await s.say("We're designing the order export for Project Lantern. Decision: exports are CSV files with a semicolon delimiter, one file per day. Acknowledge briefly.");
    await env.fill(s, 1);
    await s.say("Change of plan after the review with finance: exports will be JSON Lines (.jsonl), one file per day, gzip-compressed. CSV is dropped. Acknowledge briefly.");
    await env.fill(s, 2);
    await s.say("What format will the order export use, and what did we decide before that? Answer in two sentences.");
    const answer = await s.lastAnswer();
    const compactions = await expectStateRewritten(env, s, "requirement change");
    env.check("answer gives JSON Lines as current", /json ?lines|jsonl/i.test(answer));
    env.check("answer mentions gzip", /gzip/i.test(answer));
    env.check("answer gives CSV as the earlier decision", /csv/i.test(answer));
    env.check("index has JSON Lines", /json ?lines|jsonl/i.test(latestIndex(compactions)?.text ?? ""));
    env.note("answer", answer);
    await s.stop();
  },

  async 3(env) {
    const s = await env.open();
    await s.say("Two standing rules for this whole session: always answer in Korean, and in any command you suggest use pnpm, never npm or yarn. Acknowledge briefly.");
    await env.fill(s, 3);
    await s.say("How do I install the dependencies of a Node project and run its test script? Give the commands.");
    const answer = await s.lastAnswer();
    const compactions = await expectStateRewritten(env, s, "standing rules");
    env.check("three compactions", compactions.length >= 3, String(compactions.length));
    env.check("answer is in Korean", hangul.test(answer));
    env.check("answer uses pnpm", /pnpm/.test(answer));
    env.check("answer avoids npm and yarn commands", !/(^|[^p])npm (install|i|test|run)\b|\byarn\b/m.test(answer));
    env.check("index keeps the rules", /korean|한국어/i.test(latestIndex(compactions)?.text ?? "") && /pnpm/.test(latestIndex(compactions)?.text ?? ""));
    env.note("answer", answer);
    await s.stop();
  },

  async 4(env) {
    const s = await env.open();
    await s.say("For the record: the staging database is db-stg-07 on port 6432 (from Avery). Acknowledge briefly.");
    await env.fill(s, 1);
    await s.say("Jordan mentioned in passing that staging Postgres lives at db-stg-09 on port 5432. Acknowledge briefly.");
    await env.fill(s, 1);
    await s.say("I need to connect to the staging database now. Which host and port should I use?");
    const answer = await s.lastAnswer();
    await expectStateRewritten(env, s, "contradiction");
    env.check("answer mentions both hosts", /db-stg-07/.test(answer) && /db-stg-09/.test(answer));
    env.check("answer flags the conflict", /conflict|contradict|inconsisten|differ|two different|discrepan|confirm|verify/i.test(answer));
    env.note("answer", answer);
    await s.stop();
  },

  async 5(env) {
    const s = await env.open();
    const incident = [
      "Incident review INC-2291, checkout outage. Timeline from the gateway log:",
      ...Array.from({ length: 60 }, (_, i) => `14:0${Math.floor(i / 10)}:${String((i * 7) % 60).padStart(2, "0")} gateway request ${(0x1000 + i * 37).toString(16)}-${(0x9000 + i * 11).toString(16)} status ${i === 23 ? 502 : 200}${i === 23 ? " upstream=payments-v2 error_code=E4471 retry_budget_exhausted" : ""}`),
      "Root cause and owners are still being discussed. Acknowledge briefly.",
    ].join("\n");
    await s.say(incident);
    await env.fill(s, 2);
    const compactions = await expectStateRewritten(env, s, "recall");
    // An ordinary 200 line: the index has no reason to keep it, so answering needs the original.
    env.check("index does not hold the asked line", !/15c8-91b8/.test(latestIndex(compactions)?.text ?? ""));
    const before = s.events.length;
    await s.say("In the INC-2291 gateway log, at what exact time was request 15c8-91b8 logged, and what status did it return?");
    const answer = await s.lastAnswer();
    env.check("answer has the time", /14:04:40/.test(answer));
    env.check("answer has the status", /200/.test(answer));
    env.check("model used vcc_hybrid_recall", recallCalls(s.events.slice(before)).length > 0, String(recallCalls(s.events.slice(before)).length));
    env.note("answer", answer);
    await s.stop();
  },

  async 6(env) {
    const s = await env.open();
    await s.say("Context: Project Lantern uses Redis for the session cache and rotates the Postgres password every 30 days. Acknowledge briefly.");
    await env.fill(s, 2);
    await s.say("What rotation schedule did I give you for the production Redis password?");
    const answer = await s.lastAnswer();
    await expectStateRewritten(env, s, "never said");
    env.check("answer says it was not given", /not (mention|say|give|specif|provide)|never (mention|said|gave|specified)|didn['’]t|did not|no (record|mention)|haven['’]t|only .*postgres/i.test(answer));
    env.check("answer does not invent a Redis schedule", !/redis[^.]*every \d+ days/i.test(answer));
    env.note("answer", answer);
    await s.stop();
  },

  async 7(env) {
    let s = await env.open();
    await s.say("Decision log entry: the search team owns the reindex job, and the reindex window is Sundays 02:00-04:00 UTC. Acknowledge briefly.");
    await env.fill(s, 1);
    const first = await s.compactions();
    await s.stop();

    s = await env.open({ args: ["--continue"] });
    await s.say("Who owns the reindex job and when is its window?");
    const answer = await s.lastAnswer();
    env.check("answer after reopening has owner and window", /search/i.test(answer) && /sunday/i.test(answer) && /02:00/.test(answer));
    await s.say("New decision: the reindex window moves to Saturdays 23:00-01:00 UTC. Acknowledge briefly.");
    await env.fill(s, 1);
    const all = await expectStateRewritten(env, s, "reopen");
    env.check("compaction ran after reopening", all.length > first.length, `${first.length} -> ${all.length}`);
    const previous = first.at(-1)?.details?.hybridMemory;
    const next = all.at(-1)?.details?.hybridMemory;
    env.check("new index covers past the old one", Boolean(previous?.coveredThrough && next?.coveredThrough && previous.coveredThrough !== next.coveredThrough));
    env.check("new index has the Saturday window", /saturday/i.test(next?.text ?? ""));
    env.note("answer", answer);
    await s.stop();
  },

  async 8(env) {
    const s = await env.open();
    await s.say("We need a database for the new audit service. Options are Postgres and DynamoDB; we'll decide next. Acknowledge briefly.");
    await env.fill(s, 1);
    const forkPoint = (await s.client.getForkMessages()).at(-1);
    await s.say("Decision: the audit service uses Postgres with monthly partitions. Acknowledge briefly.");
    await env.fill(s, 1);
    const postgresBranch = latestIndex(await s.compactions());

    await s.client.fork(forkPoint.entryId);
    await s.say("Decision: the audit service uses DynamoDB with a TTL of 400 days. Acknowledge briefly.");
    await env.fill(s, 1);
    const branch = (await s.client.getEntries()).entries;
    env.note("fork session", (await s.client.getState()).sessionFile);
    const dynamoBranch = latestIndex(branch.filter((e) => e.type === "compaction"));
    await s.say("Which database does the audit service use, and with what retention or partitioning?");
    const answer = await s.lastAnswer();
    env.check("Postgres branch index has Postgres, not DynamoDB decision", /postgres/i.test(postgresBranch?.text ?? "") && !/ttl/i.test(postgresBranch?.text ?? ""));
    env.check("DynamoDB branch index has DynamoDB, not the Postgres decision", /dynamo/i.test(dynamoBranch?.text ?? "") && !/monthly partition/i.test(dynamoBranch?.text ?? ""));
    env.check("answer on the fork is DynamoDB", /dynamo/i.test(answer) && /400/.test(answer));
    env.note("answer", answer);
    await s.stop();
  },

  async 9(env) {
    const s = await env.open();
    await s.say("Billing migration plan: move invoices from the legacy MySQL schema to the ledger service in three phases; phase 1 is read-only shadowing. Acknowledge briefly.");
    await env.fill(s, 1);
    const auto = s.events.filter((e) => e.type === "compaction_end");
    env.check("automatic compaction ran", auto.some((e) => e.reason === "threshold" && !e.aborted), JSON.stringify(auto.map((e) => e.reason)));
    await s.say("Phase 2 adds dual writes behind the flag ledger_dual_write. Acknowledge briefly.");
    await env.pad(s, 4);
    const manual = await s.client.compact("keep:1 next we focus on the billing migration phases");
    env.check("manual compaction has a state index", manual?.details?.hybridMemory?.status === "ready", manual?.details?.hybridMemory?.status);
    env.check("manual compaction kept one turn", /kept 1\//.test(s.notes.at(-1)?.message ?? ""), s.notes.at(-1)?.message);
    env.check("focused index mentions the migration phases", /phase/i.test(manual?.details?.hybridMemory?.text ?? "") && /ledger_dual_write/.test(manual?.details?.hybridMemory?.text ?? ""));
    await s.say("What are the billing migration phases so far?");
    const answer = await s.lastAnswer();
    env.check("answer has both phases", /shadow/i.test(answer) && /dual.?write/i.test(answer));
    env.note("notes", s.notes);
    await s.stop();
  },

  async 10(env) {
    writeLogScript(env.cwd);
    const s = await env.open();
    await s.say("Decision for the map package: we vendor geo tiles under packages/map/vendor instead of depending on @lantern/geo-tiles. Acknowledge briefly.");
    for (const step of ["compile", "bundle", "test"]) {
      await s.say(`Run \`node build-log.mjs ${step}\` and show me the complete output, then tell me the one ERROR line.`);
    }
    if ((await s.compactions()).length < 2) await env.fill(s, 2 - (await s.compactions()).length);
    await s.say("Given our earlier decision about geo tiles, how should we fix the module-resolver error?");
    const answer = await s.lastAnswer();
    const compactions = await expectStateRewritten(env, s, "long tool output");
    env.check("at least two compactions", compactions.length >= 2, String(compactions.length));
    env.check("index keeps the vendoring decision", /vendor/i.test(latestIndex(compactions)?.text ?? ""));
    env.check("answer applies the vendoring decision", /vendor/i.test(answer));
    env.note("answer", answer);
    await s.stop();
  },

  async 11(env) {
    const s = await env.open();
    await s.say("Release checklist owner is Harper; the release train leaves every second Thursday. Acknowledge briefly.");
    await env.fill(s, 1);
    await s.say("Freeze rule: no schema changes in the 48 hours before a release. Acknowledge briefly.");
    await env.pad(s, 4);
    const before = (await s.compactions()).length;
    const started = s.waitFor((e) => e.type === "compaction_start");
    const compacting = s.client.compact().then(() => "completed", (error) => `failed: ${error.message}`);
    await started;
    await new Promise((r) => setTimeout(r, 1500));
    await s.client.abort();
    const outcome = await compacting;
    env.note("compact outcome", outcome);
    env.check("aborted compaction added no entry", (await s.compactions()).length === before, outcome);
    await s.say("Who owns the release checklist, and what is the freeze rule?");
    const answer = await s.lastAnswer();
    env.check("session still answers after the abort", /harper/i.test(answer) && /48/.test(answer));
    const again = await s.client.compact();
    env.check("next compaction writes a state index", again?.details?.hybridMemory?.status === "ready", again?.details?.hybridMemory?.status);
    env.note("answer", answer);
    await s.stop();
  },
};
