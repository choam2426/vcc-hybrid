import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const modelId = "gpt-6.1-terra";
const thinkingLevel = "low";
const methods = ["vanilla", "vcc", "hybrid"];
const providers = ["openai", "openai-codex"];

export function positiveInt(value, label) {
  if (!/^\d+$/.test(value ?? "") || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return Number(value);
}

export function compactbench(command, input, ...args) {
  const env = { ...process.env, TIKTOKEN_CACHE_DIR: join(root, ".bench", "tiktoken") };
  delete env.OPENAI_API_KEY;
  const result = spawnSync("uv", ["run", "--locked", "--no-python-downloads", "python", "bench/compactbench_adapter.py", command, ...args], {
    cwd: root, encoding: "utf8", input: input === undefined ? undefined : JSON.stringify(input),
    env,
    timeout: command === "evaluate-files" ? 600_000 : 120_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`CompactBench ${command} failed:\n${result.stderr.trim()}`);
  return JSON.parse(result.stdout);
}

export function summarize(records, phase) {
  const phases = records.filter((event) => event.phase === phase && event.type === "phase-end");
  const requests = records.filter((event) => event.phase === phase && event.type === "model-request");
  const indexes = records.filter((event) => event.phase === phase && event.type === "memory-index");
  const sum = (events, value) => events.reduce((total, event) => total + value(event), 0);
  return {
    completed: phases.filter((event) => event.status === "ok").length,
    failed: phases.filter((event) => event.status !== "ok").length,
    timeouts: phases.filter((event) => event.status === "timeout").length,
    elapsedMs: sum(phases, (event) => event.elapsedMs),
    estimatedCostUsd: sum(requests, ({ usage }) => usage
      ? usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite : 0),
    modelCalls: requests.length,
    modelResponses: requests.filter((event) => event.countedResponse).length,
    modelElapsedMs: sum(requests, (event) => event.elapsedMs),
    requestsWithoutUsage: requests.filter((event) => event.usage === null).length,
    recallCalls: sum(phases, (event) => event.recallCalls),
    recallFailures: sum(phases, (event) => event.recallFailures),
    recallRoutes: Object.fromEntries(["search", "expand", "other"].map((route) =>
      [route, sum(phases, (event) => event.recallRoutes[route])])),
    firstExpandBatches: phases.filter((event) => event.firstRecallRoute === "expand").length,
    ...(indexes.length ? { memoryIndex: {
      ...Object.fromEntries(["ready", "empty", "failed"].map((status) => [status, indexes.filter((event) => event.status === status).length])),
      failures: Object.fromEntries([...new Set(indexes.map((event) => event.reason).filter(Boolean))]
        .map((reason) => [reason, indexes.filter((event) => event.reason === reason).length])),
    } } : {}),
  };
}

export function assertMockMemoryIndex(compact, cases) {
  const index = compact.memoryIndex;
  if (compact.modelCalls !== 8 * cases || index?.ready !== 3 * cases || index.failed !== cases
    || index.empty !== cases || index.failures["rate-limit"] !== cases) {
    throw new Error("Mock hybrid did not verify index retry, empty output and compaction fallback");
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    "dry-run": { type: "boolean" },
    "provider": { type: "string" },
    "concurrency": { type: "string", default: "1" },
    "timeout-ms": { type: "string", default: "600000" },
  } });
  const dryRun = values["dry-run"] ?? false;
  const provider = values.provider ?? (dryRun ? "openai" : undefined);
  if (!providers.includes(provider)) throw new Error(`--provider must be ${providers.join(" or ")}`);
  const concurrency = positiveInt(values.concurrency, "--concurrency");
  const timeoutMs = positiveInt(values["timeout-ms"], "--timeout-ms");
  if (timeoutMs > 2_147_483_647) throw new Error("--timeout-ms exceeds the Node timer limit");
  const stateDir = join(root, ".bench");
  mkdirSync(stateDir, { recursive: true });
  const runDir = mkdtempSync(join(stateDir, "practice-"));
  const agentDir = dryRun ? join(runDir, "agent") : join(stateDir, "pi");
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_VCC_CONFIG_PATH = join(runDir, "pi-vcc-config.json");
  delete process.env.PI_PACKAGE_DIR;
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { runBaseline, runTogether } = await import("./pi-baseline.mjs");
  const runtimes = [];
  async function createModelRuntime() {
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false,
    });
    runtimes.push(runtime);
    if (dryRun) await runtime.setRuntimeApiKey(provider, "offline-pilot-placeholder");
    return runtime;
  }
  try {
    const modelRuntime = await createModelRuntime();
    if (!dryRun && !(await modelRuntime.checkAuth(provider))) {
      throw new Error(`No usable ${provider} credentials for project-local Pi (.bench/pi)`);
    }
    const model = modelRuntime.getModel(provider, modelId);
    if (!model) throw new Error(`Pi catalog does not contain ${provider}/${modelId}`);
    const practice = compactbench("prepare");
    const eventsPath = join(runDir, "events.jsonl");
    const record = (event) => appendFileSync(eventsPath, `${JSON.stringify(event)}\n`);
    const run = { dryRun, caseId: practice.caseId, provider, model: modelId,
      effort: thinkingLevel, timeoutMs, concurrency, unitPricesUsdPerMillion: model.cost };
    record({ type: "run-start", ...run });
    const started = performance.now();
    const runMethod = async (method) => {
      console.log(`Practice ${practice.caseId}: ${method}${dryRun ? " (mock model)" : ""}`);
      const result = await runBaseline({
        method, practice, model, createModelRuntime, agentDir, runDir,
        thinkingLevel, dryRun, timeoutMs, concurrency, record,
      });
      return [method, result];
    };
    const outputs = [];
    if (concurrency === 1) {
      for (const method of methods) outputs.push(await runMethod(method));
    } else {
      outputs.push(...await runTogether(methods.map(runMethod)));
    }
    const wallElapsedMs = performance.now() - started;
    const runs = Object.fromEntries(outputs);
    const scores = compactbench("evaluate", runs);
    const records = readFileSync(eventsPath, "utf8").trimEnd().split("\n").map(JSON.parse);
    const results = {};
    for (const method of methods) {
      const selected = records.filter((event) => event.method === method);
      const compact = summarize(selected, "compact");
      const answer = summarize(selected, "answer");
      results[method] = { ...scores[method], compact, answer,
        totalElapsedMs: compact.elapsedMs + answer.elapsedMs,
        totalEstimatedCostUsd: compact.estimatedCostUsd + answer.estimatedCostUsd,
      };
    }
    const report = { ...run, wallElapsedMs, plannedCompactions: practice.cycles.length,
      plannedAnswerBatches: practice.cycles.reduce((sum, cycle) => sum + cycle.batches.length, 0), results };
    writeFileSync(join(runDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Report and raw events: ${runDir}`);
    if (methods.some((method) => results[method].compact.completed !== report.plannedCompactions)) {
      throw new Error("At least one method did not reach every compaction; inspect phase-end events");
    }
    if (dryRun) {
      const batches = report.plannedAnswerBatches;
      assertMockMemoryIndex(results.hybrid.compact, 1);
      for (const method of methods) {
        const answer = results[method].answer;
        if (answer.completed !== batches || answer.recallCalls !== (method === "vanilla" ? 0 : batches)
          || answer.recallFailures !== 0) {
          throw new Error(`Mock run did not complete every answer and recall for ${method}; inspect phase-end events`);
        }
        const firstBatch = records.filter((event) => event.type === "model-request" && event.method === method
          && event.phase === "answer" && event.cycle === 0 && event.batch === 0);
        if (firstBatch[0]?.status !== "error" || firstBatch[0].countedResponse
          || firstBatch[1]?.retry !== true || !firstBatch[1].countedResponse) {
          throw new Error(`Mock 429 or recovery was not accounted for correctly: ${method}`);
        }
      }
    }
  } finally {
    await runTogether(runtimes.map((runtime) => runtime.settleCredentialWrites()));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
