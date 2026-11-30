import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { positiveInt, summarize } from "./practice.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const beamCommit = "b2da22eac88bb0874c64665f13457eb99835774a";
const beamSource = `https://raw.githubusercontent.com/mohammadtavakoli78/BEAM/${beamCommit}`;
const tier = "1M";
const tierConversations = 35;
const provider = "openai";
const modelId = "gpt-6.1-terra";
const answerEffort = "medium";
const judgeEffort = "low";
const judgeConcurrency = 8;
const judgeAttempts = 3;
const judgeRequestAttempts = 7;
const answerLanes = 5;
const phaseTimeoutMs = 900_000;
const indexTimeoutMs = 600_000;
const indexBudgetTokens = 8000;
const bootstrapSamples = 10_000;
const groups = { vanilla: ["vanilla"], vcc: ["vcc"], "hybrid-index-state": ["C-state"] };
const comparisons = [["C-state", "vcc"], ["C-state", "vanilla"]];

// Question wording, judge prompt and scoring follow the BEAM reference code at the pinned commit:
// src/answer_probing_questions/long_term_memory_methods.py, src/evaluation/compute_metrics.py, src/evaluation/report_results.py
const questionPrompt = (question) => `NOTE: Only provide the answer without any explanations.\nQuestion: ${question}`;
const equivalenceSystem = [
  "You are a binary classifier.",
  "If the TWO snippets describe the SAME event/fact, reply **YES**",
  "Otherwise reply **NO**. No extra words.",
  "DO NOT provide any exaplanation.",
].join("\n");
const equivalenceUser = (first, second) => `First snippet: ${first} \n\nSecond snippet: ${second}`;

async function beamFile(path) {
  const local = join(root, ".bench", "data", `beam-${beamCommit}`, path);
  if (!existsSync(local)) {
    const response = await fetch(`${beamSource}/${path}`, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`BEAM download failed (${response.status}): ${path}`);
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(`${local}.part`, await response.text());
    renameSync(`${local}.part`, local);
  }
  return readFileSync(local, "utf8");
}

async function judgePromptTemplate() {
  const match = (await beamFile("src/prompts.py")).match(/^unified_llm_judge_base_prompt = """([\s\S]*?)"""/m);
  if (!match || match[1].includes("\\") || !match[1].includes("<rubric_item>") || !match[1].includes("<llm_response>")) {
    throw new Error("BEAM judge prompt is not in the expected form");
  }
  return match[1];
}

async function loadConversation(conversation) {
  const chat = JSON.parse(await beamFile(`chats/${tier}/${conversation}/chat.json`));
  const probing = JSON.parse(await beamFile(`chats/${tier}/${conversation}/probing_questions/probing_questions.json`));
  const messages = chat.flatMap(({ turns }) => turns.flat());
  if (messages.some(({ role }) => !["user", "assistant"].includes(role))) throw new Error(`BEAM conversation ${conversation}: unexpected role`);
  const renumbered = messages.filter(({ id }, index) => id !== index).length;
  let position = 0;
  const questions = Object.entries(probing).flatMap(([category, items]) => items.map(({ question, rubric }, index) => {
    if (!question || !rubric?.length) throw new Error(`BEAM conversation ${conversation}: ${category} question ${index} has no rubric`);
    return { category, index, question, rubric };
  }));
  const practice = { caseId: `beam-${tier}-${conversation}`, cycles: chat.map(({ turns }, cycle) => ({
    cycle, turns: turns.flat().map(({ role, content }) => ({ id: position++, role, content })),
    batches: cycle === chat.length - 1 ? questions.map(({ question }) => questionPrompt(question)) : [],
  })) };
  return { conversation, practice, questions, messages: messages.length, renumbered,
    characters: messages.reduce((sum, { content }) => sum + content.length, 0) };
}

function parseConversations(text) {
  const picked = text.split(",").flatMap((part) => {
    const [first, last = first] = part.split("-").map((n) => positiveInt(n, "--conversations"));
    if (last < first || last > tierConversations) throw new Error(`--conversations must lie within 1-${tierConversations}`);
    return Array.from({ length: last - first + 1 }, (_, i) => first + i);
  });
  if (new Set(picked).size !== picked.length) throw new Error("--conversations repeats a conversation");
  return picked;
}

function pool(limit) {
  const waiting = [];
  let active = 0;
  return async (work) => {
    if (active >= limit) await new Promise((resolve) => waiting.push(resolve));
    active++;
    try {
      return await work();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

function parseJudgement(text) {
  const fenced = text.trim().match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/);
  const body = fenced ? fenced[1] : text.trim();
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    const object = body.match(/\{[\s\S]*?\}/);
    if (!object) throw new Error("No JSON in the judge response");
    parsed = JSON.parse(object[0]);
  }
  const score = Number(Array.isArray(parsed.score) ? parsed.score[0] : parsed.score);
  if (![0, 0.5, 1].includes(score)) throw new Error(`Judge score out of scale: ${parsed.score}`);
  return { score, reason: parsed.reason };
}

function canonicalJudgement(kind, text) {
  if (kind === "equivalence") return /^\W*(yes|no)\W*$/i.test(text.trim());
  try {
    return typeof JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")).score === "number";
  } catch {
    return false;
  }
}

export function kendallTauB(x, y) {
  let concordant = 0, discordant = 0, onlyX = 0, onlyY = 0;
  for (let i = 0; i < x.length; i++) {
    for (let j = i + 1; j < x.length; j++) {
      const dx = Math.sign(x[i] - x[j]), dy = Math.sign(y[i] - y[j]);
      if (dx && dy) dx === dy ? concordant++ : discordant++;
      else if (dy) onlyX++;
      else if (dx) onlyY++;
    }
  }
  const pairs = concordant + discordant;
  return (concordant - discordant) / Math.sqrt((pairs + onlyX) * (pairs + onlyY));
}

async function eventOrdering(reference, answer, same) {
  const used = new Set();
  const system = [];
  for (const line of answer.split("\n")) {
    let matched;
    for (let index = 0; index < reference.length && matched === undefined; index++) {
      if (!used.has(index) && await same(reference[index], line)) matched = index;
    }
    if (matched !== undefined) used.add(matched);
    system.push(matched === undefined ? line : reference[matched]);
  }
  const union = [...new Set([...reference, ...system])];
  const rank = (sequence) => {
    const positions = new Map(sequence.map((item, index) => [item, index + 1]));
    return union.map((item) => positions.get(item) ?? union.length + 1);
  };
  const tau = kendallTauB(rank(reference), rank(system));
  return { tauNorm: Number.isNaN(tau) ? 0 : (tau + 1) / 2, tauUndefined: Number.isNaN(tau), matched: used.size };
}

async function scoreAnswers(questions, answers, template, ask, run) {
  const fill = (item, answer) => template.split("<rubric_item>").join(item).split("<llm_response>").join(answer);
  return Promise.all(questions.map(async ({ category, index, rubric }, position) => {
    const answer = answers[position];
    if (answer === undefined) return { category, index, answered: false, score: 0 };
    const judgements = await Promise.all(rubric.map((item) => run(async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          return parseJudgement(await ask("rubric", undefined, fill(item, answer), attempt > 1));
        } catch (error) {
          if (attempt >= judgeAttempts) throw error;
        }
      }
    })));
    const rubricScore = judgements.reduce((sum, { score }) => sum + score, 0) / rubric.length;
    if (category !== "event_ordering") return { category, index, answered: true, score: rubricScore, judgements };
    const ordering = await eventOrdering(rubric, answer, (first, second) =>
      run(async () => (await ask("equivalence", equivalenceSystem, equivalenceUser(first, second))).toLowerCase().includes("yes")));
    return { category, index, answered: true, score: ordering.tauNorm, rubricScore, ordering, judgements };
  }));
}

function byCategory(scored) {
  const categories = {};
  for (const { category, score } of scored) (categories[category] ??= []).push(score);
  const means = Object.fromEntries(Object.entries(categories).map(([category, scores]) =>
    [category, scores.reduce((sum, score) => sum + score, 0) / scores.length]));
  const values = Object.values(means);
  return { overall: values.reduce((sum, score) => sum + score, 0) / values.length, categories: means };
}

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;

function signTest(wins, losses) {
  const n = wins + losses;
  const choose = (k) => { let r = 1; for (let i = 0; i < k; i++) r = r * (n - i) / (i + 1); return r; };
  let p = 0;
  for (let j = 0; j <= n; j++) if (Math.min(j, n - j) <= Math.min(wins, losses)) p += choose(j) / 2 ** n;
  return Math.min(1, p);
}

// Mulberry32: https://gist.github.com/tommyettinger/46a874533244883189143505d203312c
export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pairedComparison(differences, samples = bootstrapSamples, seed = 7) {
  const random = seededRandom(seed);
  const means = Array.from({ length: samples }, () =>
    mean(differences.map(() => differences[Math.floor(random() * differences.length)]))).sort((a, b) => a - b);
  const wins = differences.filter((d) => d > 0).length, losses = differences.filter((d) => d < 0).length;
  return { meanDifference: mean(differences), bootstrap95: [means[Math.floor(samples * 0.025)], means[Math.ceil(samples * 0.975) - 1]],
    wins, losses, ties: differences.length - wins - losses, signTestP: signTest(wins, losses) };
}

const sessionDirs = { vanilla: "session-a", vcc: "session-b", "hybrid-index-state": "session-c" };

function unitCounts(compactRecords, answerRecords) {
  const compactPhases = compactRecords.filter((event) => event.type === "phase-end" && event.phase === "compact");
  const answerPhases = answerRecords.filter((event) => event.type === "phase-end" && event.phase === "answer");
  const cost = (rows) => rows.reduce((total, { usage }) => total + (usage ? usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite : 0), 0);
  const requests = (rows, phase) => rows.filter((event) => event.type === "model-request" && event.phase === phase);
  const first = requests(answerRecords, "answer").filter((event) => event.request === 1 && event.usage);
  return {
    compactions: compactPhases.length, compactCostUsd: cost(requests(compactRecords, "compact")),
    compactElapsedMs: compactPhases.reduce((total, event) => total + event.elapsedMs, 0),
    questions: answerPhases.length, answerCostUsd: cost(requests(answerRecords, "answer")),
    answerElapsedMs: answerPhases.reduce((total, event) => total + event.elapsedMs, 0),
    recallCalls: answerPhases.reduce((total, event) => total + event.recallCalls, 0),
    firstRequests: first.length, firstRequestInputTokens: first.reduce((total, { usage }) => total + usage.input + usage.cacheRead + usage.cacheWrite, 0),
  };
}

function perUnit(counts) {
  const ratio = (value, by) => (by ? value / by : null);
  return {
    compactCostUsdPerCompaction: ratio(counts.compactCostUsd, counts.compactions),
    compactSecondsPerCompaction: ratio(counts.compactElapsedMs / 1000, counts.compactions),
    answerCostUsdPerQuestion: ratio(counts.answerCostUsd, counts.questions),
    answerSecondsPerQuestion: ratio(counts.answerElapsedMs / 1000, counts.questions),
    recallCallsPerQuestion: ratio(counts.recallCalls, counts.questions),
    firstRequestInputTokens: ratio(counts.firstRequestInputTokens, counts.firstRequests),
    totalCostUsdUnderBeam: counts.compactCostUsd + counts.answerCostUsd,
  };
}

const readEvents = (dir) => readFileSync(join(dir, "events.jsonl"), "utf8").trimEnd().split("\n").map(JSON.parse);

async function main() {
  const { values } = parseArgs({ options: {
    "dry-run": { type: "boolean" }, conversations: { type: "string", default: `1-${tierConversations}` },
    parallel: { type: "string", default: "3" }, phases: { type: "string", default: "6" }, resume: { type: "string" },
    "answers-from": { type: "string" },
  } });
  const dryRun = Boolean(values["dry-run"]);
  const conversations = parseConversations(values.conversations);
  const parallel = positiveInt(values.parallel, "--parallel");
  const phaseLimit = positiveInt(values.phases, "--phases");
  const stateDir = join(root, ".bench");
  mkdirSync(stateDir, { recursive: true });
  const runDir = values.resume ?? mkdtempSync(join(stateDir, "beam-"));
  const agentDir = dryRun ? join(runDir, "agent") : join(stateDir, "pi");
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_VCC_CONFIG_PATH = join(runDir, "pi-vcc-config.json");
  delete process.env.PI_PACKAGE_DIR;

  const loaded = [];
  for (const conversation of conversations) loaded.push(await loadConversation(conversation));
  const template = await judgePromptTemplate();
  const methods = Object.values(groups).flat();
  const compactionByMethod = Object.fromEntries(Object.entries(groups).flatMap(([compact, variants]) => variants.map((variant) => [variant, compact])));
  const planFile = join(runDir, "plan.json");
  const previous = values.resume ? JSON.parse(readFileSync(planFile, "utf8")) : undefined;
  const legacy = previous && previous.answerSystemPrompt === undefined;
  const answersFrom = values["answers-from"] ?? previous?.answersFrom;
  const sourcePlan = answersFrom ? JSON.parse(readFileSync(join(answersFrom, "plan.json"), "utf8")) : undefined;
  if (sourcePlan && (sourcePlan.answersFrom || sourcePlan.dryRun !== dryRun || sourcePlan.beamCommit !== beamCommit || sourcePlan.indexBudgetTokens !== indexBudgetTokens)) {
    throw new Error("--answers-from must name a compaction run with the same settings");
  }
  const plan = { dryRun, benchmark: "BEAM", beamCommit, tier, conversations, compactionBoundary: "batch", retainedRawMessages: "default",
    indexBudgetTokens, indexExposure: "latest-rewrite", compactionByMethod, comparisons,
    answer: { provider, model: modelId, effort: answerEffort, lanes: answerLanes }, judge: { provider, model: modelId, effort: judgeEffort },
    phaseTimeoutMs, indexTimeoutMs,
    ...(legacy ? {} : { answerSystemPrompt: "pi-default", sessionDirs }),
    ...(answersFrom ? { answersFrom } : {}),
    sizes: loaded.map(({ conversation, practice, messages, renumbered, characters, questions }) =>
      ({ conversation, compactions: practice.cycles.length, messages, renumbered, characters, questions: questions.length })) };
  if (previous) {
    if (JSON.stringify({ ...previous, conversations: null, sizes: null }) !== JSON.stringify({ ...plan, conversations: null, sizes: null })) {
      throw new Error("--resume must repeat the settings of the original run");
    }
    plan.conversations = [...new Set([...previous.conversations, ...conversations])].sort((a, b) => a - b);
    plan.sizes = plan.conversations.map((c) => plan.sizes.find((s) => s.conversation === c) ?? previous.sizes.find((s) => s.conversation === c));
  }
  writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`);
  console.log(`BEAM ${tier} ${values.conversations}: ${runDir}${answersFrom ? ` (answers from ${answersFrom})` : ""}`);

  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { runGuidanceVariants, runTogether } = await import("./pi-baseline.mjs");
  const runtimes = [];
  async function createModelRuntime() {
    const instance = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    runtimes.push(instance);
    if (dryRun) await instance.setRuntimeApiKey(provider, "offline-pilot-placeholder");
    return instance;
  }
  const eventsFile = join(runDir, "events.jsonl");
  const record = (event) => appendFileSync(eventsFile, `${JSON.stringify(event)}\n`);
  record({ type: "run-start", at: new Date().toISOString(), conversations, parallel, phases: phaseLimit, answersFrom });
  try {
    const judgeRuntime = await createModelRuntime();
    if (!dryRun && !(await judgeRuntime.checkAuth(provider))) throw new Error(`No usable ${provider} credentials for .bench/pi`);
    const model = judgeRuntime.getModel(provider, modelId);
    if (!model) throw new Error(`Pi catalog does not contain ${provider}/${modelId}`);

    const runConversation = pool(parallel);
    const schedule = pool(phaseLimit);
    const failures = [];
    const waiting = [];
    await Promise.all(loaded.map(({ conversation, practice, questions }) => runConversation(async () => {
      const convDir = join(runDir, `conversation-${conversation}`);
      if (existsSync(join(convDir, "answers.json"))) return;
      const sourceDir = answersFrom && join(answersFrom, `conversation-${conversation}`);
      if (sourceDir && !existsSync(join(sourceDir, "answers.json"))) {
        waiting.push(conversation);
        return;
      }
      mkdirSync(convDir, { recursive: true });
      const attempt = new Date().toISOString();
      const tagged = (event) => record({ ...event, conversation, attempt });
      tagged({ type: "conversation-start", at: attempt });
      const started = performance.now();
      const last = practice.cycles.length - 1;
      try {
        const arms = await runTogether(Object.entries(groups).map(async ([method, variants]) => {
          const armFile = join(convDir, `arm-${method}.json`);
          if (existsSync(armFile)) return JSON.parse(readFileSync(armFile, "utf8"));
          const sessionDir = legacy ? method : sessionDirs[method];
          rmSync(join(convDir, sessionDir), { recursive: true, force: true });
          try {
            const outputs = await runGuidanceVariants({
              practice, model, createModelRuntime, agentDir, runDir: convDir, thinkingLevel: answerEffort, dryRun, schedule,
              timeoutMs: phaseTimeoutMs, indexTimeoutMs, concurrency: answerLanes, record: tagged, validateEffort: dryRun ? undefined : answerEffort,
              indexBudgetTokens: method === "hybrid-index-state" ? indexBudgetTokens : undefined,
              sessionDir, piDefaultPrompt: !legacy,
              ...(sourceDir ? { replayCaseDir: sourceDir, replaySessionDir: sourcePlan.sessionDirs?.[method] ?? method } : {}),
            }, method, variants);
            const arm = { attempt, variants: Object.fromEntries(variants.map((variant) => [variant,
              { answers: questions.map((_, position) => outputs[variant].answers[`${last}:${position}`]), context: outputs[variant].contexts[last] }])) };
            const missing = Object.values(arm.variants).reduce((total, { answers }) => total + answers.filter((answer) => !answer?.trim()).length, 0);
            if (missing) throw new Error(`${method}: ${missing} questions without an answer, or a compaction failed`);
            writeFileSync(armFile, JSON.stringify(arm));
            tagged({ type: "arm-end", method, status: "ok" });
            return arm;
          } catch (error) {
            tagged({ type: "arm-end", method, status: "failed", message: error instanceof Error ? error.message : String(error) });
            throw error;
          }
        }));
        const outputs = Object.assign({}, ...arms.map(({ variants }) => variants));
        writeFileSync(join(convDir, "contexts.json"), JSON.stringify(Object.fromEntries(methods.map((method) => [method, outputs[method].context]))));
        writeFileSync(join(convDir, "answers.json"), `${JSON.stringify(Object.fromEntries(methods.map((method) => [method, questions.map(({ category, index, question }, position) =>
          ({ category, index, question, answer: outputs[method].answers[position] }))])), null, 2)}\n`);
        tagged({ type: "conversation-end", wallElapsedMs: performance.now() - started, at: new Date().toISOString() });
        console.log(`conversation ${conversation}: answered (${((performance.now() - started) / 60000).toFixed(1)} min)`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push({ conversation, message });
        tagged({ type: "conversation-failed", message, at: new Date().toISOString() });
        console.error(`conversation ${conversation} failed: ${message}`);
      }
    })));
    if (waiting.length) console.log(`conversations not yet compacted in ${answersFrom}: ${waiting.join(", ")}`);

    const judgedFile = join(runDir, "judge-responses.jsonl");
    const judgedLines = existsSync(judgedFile) ? readFileSync(judgedFile, "utf8").trimEnd().split("\n").filter(Boolean).map(JSON.parse) : [];
    const judged = new Map(judgedLines.map(({ key, response, kind }) => [key, { response, kind }]));
    const inflight = new Map();
    const judgeRun = { calls: 0, estimatedCostUsd: 0 };
    async function request(systemPrompt, text) {
      for (let attempt = 1; ; attempt++) {
        const result = await judgeRuntime.streamSimple(model, { systemPrompt,
          messages: [{ role: "user", content: text, timestamp: Date.now() }] },
          { reasoning: judgeEffort, cacheRetention: "none", signal: AbortSignal.timeout(180_000) }).result();
        if (result.stopReason === "stop") {
          return { text: result.content.filter((part) => part.type === "text").map((part) => part.text).join(""), costUsd: result.usage.cost.total };
        }
        if (attempt >= judgeRequestAttempts) throw new Error(`Judge request failed: ${result.errorMessage ?? result.stopReason}`);
        await wait(2000 * 2 ** attempt);
      }
    }
    async function ask(kind, systemPrompt, text, fresh = false) {
      const key = createHash("sha256").update(JSON.stringify([systemPrompt ?? null, text])).digest("hex");
      if (!fresh && judged.has(key)) return judged.get(key).response;
      if (!fresh && inflight.has(key)) return inflight.get(key);
      const pending = (async () => {
        const { text: response, costUsd } = dryRun ? { text: systemPrompt ? "YES" : '{"score": 1.0, "reason": "offline"}', costUsd: 0 } : await request(systemPrompt, text);
        judgeRun.calls++;
        judgeRun.estimatedCostUsd += costUsd;
        judged.set(key, { response, kind });
        appendFileSync(judgedFile, `${JSON.stringify({ key, kind, response, costUsd })}\n`);
        return response;
      })();
      if (!fresh) inflight.set(key, pending);
      try {
        return await pending;
      } finally {
        if (inflight.get(key) === pending) inflight.delete(key);
      }
    }
    const run = pool(judgeConcurrency);
    const answered = plan.conversations.filter((c) => existsSync(join(runDir, `conversation-${c}`, "answers.json")));
    const records = readEvents(runDir);
    const sourceRecords = answersFrom ? readEvents(answersFrom) : records;
    const perConversation = {};
    for (const conversation of answered) {
      const convDir = join(runDir, `conversation-${conversation}`);
      const { questions } = loaded.find((c) => c.conversation === conversation) ?? await loadConversation(conversation);
      const answers = JSON.parse(readFileSync(join(convDir, "answers.json"), "utf8"));
      const scores = Object.fromEntries(await Promise.all(methods.map(async (method) =>
        [method, await scoreAnswers(questions, answers[method].map(({ answer }) => answer), template, ask, run)])));
      writeFileSync(join(convDir, "scores.json"), `${JSON.stringify(scores, null, 2)}\n`);
      const caseId = `beam-${tier}-${conversation}`;
      perConversation[conversation] = Object.fromEntries(methods.map((method) => {
        const group = compactionByMethod[method];
        const armAttempt = (dir) => JSON.parse(readFileSync(join(dir, `conversation-${conversation}`, `arm-${group}.json`), "utf8")).attempt;
        const answerAttempt = armAttempt(runDir);
        const compactAttempt = answersFrom ? armAttempt(answersFrom) : answerAttempt;
        const compactRecords = sourceRecords.filter((event) => event.caseId === caseId && event.attempt === compactAttempt && event.method === group);
        const answerRecords = records.filter((event) => event.caseId === caseId && event.attempt === answerAttempt && event.method === method);
        const indexes = compactRecords.filter((event) => event.type === "memory-index");
        return [method, { ...byCategory(scores[method]), counts: unitCounts(compactRecords, answerRecords),
          compact: summarize(compactRecords, "compact"), answer: summarize(answerRecords, "answer"),
          systemChars: [...new Set(answerRecords.filter((event) => event.type === "model-request").map((event) => event.systemChars))],
          ...(indexes.length ? { finalIndexCharacters: indexes.at(-1).characters } : {}) }];
      }));
    }

    const armAttempts = records.filter((event) => event.type === "arm-end");
    const results = Object.fromEntries(methods.map((method) => {
      const rows = answered.map((c) => perConversation[c][method]);
      const categories = [...new Set(rows.flatMap((row) => Object.keys(row.categories)))];
      const counts = Object.fromEntries(Object.keys(rows[0]?.counts ?? {}).map((key) => [key, rows.reduce((total, row) => total + row.counts[key], 0)]));
      return [method, { overall: rows.length ? mean(rows.map((row) => row.overall)) : null,
        categories: Object.fromEntries(categories.map((category) => [category, mean(rows.map((row) => row.categories[category]))])),
        units: perUnit(counts), counts,
        failedArmAttempts: armAttempts.filter((event) => event.method === compactionByMethod[method] && event.status === "failed").length,
        systemChars: [...new Set(rows.flatMap((row) => row.systemChars))],
        ...(rows[0]?.compact.memoryIndex ? { memoryIndex: Object.fromEntries(["ready", "empty", "failed"].map((status) => [status, rows.reduce((total, row) => total + row.compact.memoryIndex[status], 0)])) } : {}),
      }];
    }));
    const paired = Object.fromEntries(comparisons.map(([x, y]) => [`${x} - ${y}`,
      answered.length ? pairedComparison(answered.map((c) => perConversation[c][x].overall - perConversation[c][y].overall)) : null]));
    const cachedLines = existsSync(judgedFile) ? readFileSync(judgedFile, "utf8").trimEnd().split("\n").filter(Boolean).map(JSON.parse) : [];
    const judgeUsage = { thisRun: judgeRun, recordedCalls: cachedLines.length,
      recordedCostUsd: cachedLines.reduce((total, line) => total + (line.costUsd ?? 0), 0),
      callsWithoutCost: cachedLines.filter((line) => line.costUsd === undefined).length,
      nonCanonicalResponses: [...judged.values()].filter(({ kind, response }) => kind && !canonicalJudgement(kind, response)).length,
      responsesWithoutKind: [...judged.values()].filter(({ kind }) => !kind).length };
    const partial = answered.length !== plan.conversations.length;
    const report = { ...plan, partial, answeredConversations: answered, failures, waiting, judgeUsage, results, paired,
      perConversation: Object.fromEntries(answered.map((c) => [c, Object.fromEntries(methods.map((method) => {
        const { overall, categories, counts, finalIndexCharacters } = perConversation[c][method];
        return [method, { overall, categories, ...perUnit(counts), recallCalls: counts.recallCalls, finalIndexCharacters }];
      }))])) };
    writeFileSync(join(runDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (partial) console.log(`PARTIAL: ${answered.length}/${plan.conversations.length} conversations answered`);
    for (const [method, result] of Object.entries(results)) {
      const u = result.units;
      console.log(`${method}: ${result.overall?.toFixed(3)} (compact $${u.compactCostUsdPerCompaction?.toFixed(3)}/${u.compactSecondsPerCompaction?.toFixed(0)}s, answer $${u.answerCostUsdPerQuestion?.toFixed(4)}, recall ${u.recallCallsPerQuestion?.toFixed(2)}/q)`);
    }
    for (const [label, comparison] of Object.entries(paired)) {
      if (comparison) console.log(`${label}: ${comparison.meanDifference.toFixed(3)} [${comparison.bootstrap95.map((v) => v.toFixed(3)).join(", ")}] +${comparison.wins}/-${comparison.losses} p=${comparison.signTestP.toFixed(3)}`);
    }
    console.log(`BEAM report: ${join(runDir, "report.json")}`);
    if (failures.length) throw new Error(`Failed conversations: ${failures.map(({ conversation }) => conversation).join(", ")}; rerun with --resume ${runDir}`);
    if (dryRun && methods.some((method) => perConversation[answered[0]][method].categories.abstention !== 1
      || !(perConversation[answered[0]][method].categories.event_ordering > 0)
      || (method === "C-state" && !perConversation[answered[0]][method].compact.memoryIndex?.ready && !answersFrom))) {
      throw new Error("BEAM dry run did not verify the state index and scoring");
    }
  } finally {
    await Promise.all(runtimes.map((instance) => instance.settleCredentialWrites()));
  }
}

const isEntry = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isEntry) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
