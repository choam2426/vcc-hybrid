import { execFile } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  createAgentSession, createBashToolDefinition, createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  DefaultResourceLoader, estimateTokens, generateSummaryWithUsage, getLatestCompactionEntry, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { evidenceIndex, stateIndexPrompt, summarizeMemory, withHybridCompaction } from "./hybrid-compaction.mjs";
import { evidenceStateGuidance } from "./pi-baseline.mjs";

const arms = ["full", "pi", "vcc", "hybrid"];
const excluded = new Set(["pytest-dev__pytest-10051", "pytest-dev__pytest-7236", "pytest-dev__pytest-7324", "pytest-dev__pytest-5809"]);
const resumePrompt = "继续完成任务：确保修复生效并通过相关测试。";
const checkpointWork = 8;
const safetyLimit = 50;
const stateBudgetTokens = 8000;
const RECALL = "vcc_recall";
const provider = "openai";
const modelId = "gpt-6.1-terra";
const thinkingLevel = "medium";
const agentUser = "agent";
const secretName = /(LLM__|API_?KEY|ACCESS_?TOKEN|SECRET|TOKEN)/i;
const helper = fileURLToPath(new URL("./code_repair.py", import.meta.url));
const vccPath = fileURLToPath(import.meta.resolve("@sting8k/pi-vcc"));
const run = promisify(execFile);

const { values } = parseArgs({ options: {
  out: { type: "string", default: "/out" },
  instances: { type: "string", default: "all" },
  arms: { type: "string", default: arms.join(",") },
  repeats: { type: "string", default: "3" },
  concurrency: { type: "string", default: "8" },
  "timeout-ms": { type: "string", default: String(30 * 60 * 1000) },
  "prepare-only": { type: "boolean", default: false },
} });
const out = values.out;
const repeats = Number(values.repeats);
const concurrency = Number(values.concurrency);
const timeoutMs = Number(values["timeout-ms"]);
const selectedArms = values.arms.split(",");
if (selectedArms.some((arm) => !arms.includes(arm))) throw new Error(`--arms must be a subset of ${arms.join(",")}`);
for (const [name, value] of Object.entries({ repeats, concurrency, timeoutMs })) {
  if (!Number.isInteger(value) || value < 1) throw new Error(`Invalid ${name}`);
}

const agentDir = "/secrets";
const authPath = join(agentDir, "auth.json");
const offered = JSON.parse(await text(process.stdin))[provider];
const current = existsSync(authPath) ? JSON.parse(readFileSync(authPath, "utf8"))[provider] : undefined;
if (!offered && !current) throw new Error(`Expected ${provider} credentials on stdin`);
chmodSync(agentDir, 0o700);
if (!current || offered?.expires > current.expires) writeFileSync(authPath, JSON.stringify({ [provider]: offered }), { mode: 0o600 });
process.env.PI_OFFLINE = "1";
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_VCC_CONFIG_PATH = join(out, "pi-vcc-config.json");
delete process.env.PI_PACKAGE_DIR;

async function python(...args) {
  const { stdout } = await run("python", [helper, ...args], { maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

function runtime() {
  return ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function workTreeTools(cwd, venv) {
  const bash = createBashToolDefinition(cwd, { exposeSessionEnvironment: false, spawnHook: (context) => ({
    ...context,
    command: `exec setpriv --reuid=${agentUser} --regid=${agentUser} --init-groups -- bash -c ${shellQuote(context.command)}`,
    env: {
      ...Object.fromEntries(Object.entries(context.env).filter(([name]) => !secretName.test(name))),
      HOME: `/home/${agentUser}`, PATH: `${venv}/bin:${context.env.PATH}`, PYTHONPATH: cwd, SETUPTOOLS_SCM_PRETEND_VERSION_FOR_PYTEST: "7.99.0",
    },
  }) });
  const guarded = (definition) => ({ ...definition, execute(toolCallId, params, ...rest) {
    const target = resolve(cwd, params.path);
    if (target === agentDir || target.startsWith(agentDir + sep) || target.startsWith("/proc" + sep)) throw new Error(`Access denied: ${params.path}`);
    return definition.execute(toolCallId, params, ...rest);
  } });
  return [bash, ...[createReadToolDefinition, createEditToolDefinition, createWriteToolDefinition].map((create) => guarded(create(cwd)))];
}

const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function frozenAssistant(content, stopReason, timestamp) {
  return { role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "frozen", content, stopReason, usage: zeroUsage, timestamp };
}

function appendHistory(manager, history) {
  let timestamp = Date.now() - history.length * 1000;
  const textPart = (value) => ({ type: "text", text: value });
  const plain = (content) => typeof content === "string" ? content : content.map((part) => part.text).join("\n");
  const toolNames = new Map();
  for (const message of history) {
    if (message.role === "assistant") {
      const content = message.content.filter((part) => ["text", "tool_use"].includes(part.type)).map((part) => {
        if (part.type === "text") return textPart(part.text);
        toolNames.set(part.id, part.name);
        return { type: "toolCall", id: part.id, name: part.name, arguments: part.input };
      });
      manager.appendMessage(frozenAssistant(content, content.some((part) => part.type === "toolCall") ? "toolUse" : "stop", timestamp++));
    } else if (Array.isArray(message.content) && message.content.every((part) => part.type === "tool_result")) {
      for (const part of message.content) {
        manager.appendMessage({ role: "toolResult", toolCallId: part.tool_use_id, toolName: toolNames.get(part.tool_use_id),
          content: [textPart(plain(part.content))], isError: Boolean(part.is_error), timestamp: timestamp++ });
      }
    } else if (message.role === "user") {
      manager.appendMessage({ role: "user", content: [textPart(plain(message.content))], timestamp: timestamp++ });
    } else {
      throw new Error("Unsupported history message");
    }
  }
}

function stopStream(model) {
  const stream = createAssistantMessageEventStream();
  const message = { ...frozenAssistant([], "stop", Date.now()), api: model.api, provider: model.provider, model: model.id };
  stream.push({ type: "done", reason: "stop", message });
  return stream;
}

function meter(modelRuntime, record, onCheckpoint) {
  const upstream = modelRuntime.streamSimple.bind(modelRuntime);
  const state = { phase: "compact", pending: [], work: 0, recallOnly: 0, total: 0, resumeRequests: 0, checkpoint: null, limit: null, last: null };
  modelRuntime.streamSimple = (model, context, options) => {
    const phase = state.phase;
    if (phase === "resume" && state.work >= checkpointWork && !state.checkpoint) {
      state.checkpoint = { work: state.work, recallOnly: state.recallOnly, total: state.total, requests: state.resumeRequests };
      onCheckpoint();
    }
    if (phase === "resume" && state.total >= safetyLimit) {
      state.limit = "safety-limit";
      return stopStream(model);
    }
    if (phase === "resume") state.resumeRequests++;
    const started = new Date();
    let wireEffort;
    const prior = options?.onPayload;
    const sent = { ...options, onPayload: async (payload, payloadModel) => {
      const body = await prior?.(payload, payloadModel) ?? payload;
      wireEffort = body.reasoning_effort ?? body.reasoning?.effort;
      if (wireEffort !== thinkingLevel) throw new Error(`Expected wire effort ${thinkingLevel}; got ${wireEffort}`);
      return body;
    } };
    const finish = (status, usage, tools, error) => {
      const counted = ["stop", "toolUse", "length"].includes(status);
      if (phase === "resume" && counted) {
        state.total++;
        if (tools.some((name) => name !== RECALL)) state.work++;
        else if (tools.length) state.recallOnly++;
      }
      record({ type: "model-request", phase, status, counted, tools, wireEffort, error, usage, startedAt: started.toISOString(), elapsedMs: Date.now() - started });
    };
    const stream = upstream(model, context, sent);
    state.pending.push(stream.result().then((message) => {
      if (phase === "resume") state.last = message;
      finish(message.stopReason, message.usage.totalTokens > 0 ? message.usage : null,
        message.content.filter((part) => part.type === "toolCall").map((part) => part.name), message.errorMessage);
    }, (error) => finish("error", null, [], error instanceof Error ? error.message : String(error))));
    return stream;
  };
  return state;
}

function contextTokens(messages) {
  return messages.reduce((sum, message) => sum + estimateTokens(message), 0);
}

async function runJob({ iid, arm, repeat, prepared, history, model }) {
  const file = join(out, "results", iid, `${arm}-r${repeat}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const key = { iid, arm, repeat };
  const events = [];
  const record = (event) => { events.push(event); appendFileSync(join(out, "events.jsonl"), `${JSON.stringify({ ...key, ...event })}\n`); };
  const cwd = `/compact-bench/e1/work/${iid}.D3`;
  await python("restore", iid, cwd);
  const started = performance.now();
  const modelRuntime = await runtime();
  const checkpointDir = `${cwd}-at${checkpointWork}`;
  rmSync(checkpointDir, { recursive: true, force: true });
  const state = meter(modelRuntime, record, () => {
    cpSync(cwd, checkpointDir, { recursive: true, preserveTimestamps: true, filter: (source) => !source.endsWith("/__pycache__") });
    result.recallCallsAtCheckpoint = result.recallCalls;
  });
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 1 }, cacheWarming: "off",
    retry: { enabled: true, maxRetries: 3, provider: { maxRetries: 0 } },
  });
  const summaryOptions = { ...settingsManager.getProviderRetrySettings(), reasoning: thinkingLevel };
  const recall = arm === "vcc" || arm === "hybrid";
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, additionalExtensionPaths: recall ? [vccPath] : [], noExtensions: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, appendSystemPromptOverride: () => [],
    extensionsOverride: arm === "hybrid" ? (base) => withHybridCompaction(base, vccPath,
      (input, signal) => summarizeMemory(modelRuntime, model, summaryOptions, input, signal, stateIndexPrompt),
      evidenceStateGuidance, evidenceIndex.heading, undefined, stateBudgetTokens) : undefined,
  });
  await resourceLoader.reload();
  const manager = SessionManager.create(cwd, join(out, "sessions", iid, `${arm}-r${repeat}`));
  appendHistory(manager, history);
  const historyTokens = contextTokens(manager.buildSessionContext().messages);
  const tools = ["read", "bash", "edit", "write", ...(recall ? [RECALL] : [])];
  const result = { ...key, checkpointPass: prepared.checkpointPass, historyTokens, compaction: {}, toolCalls: {}, recallCalls: 0 };
  let session;
  try {
    if (arm === "pi") {
      const { text: summary, usage } = await generateSummaryWithUsage(manager.getBranch().map((entry) => entry.message), model,
        undefined, undefined, undefined, AbortSignal.timeout(timeoutMs), undefined, undefined, thinkingLevel,
        modelRuntime.streamSimple.bind(modelRuntime));
      if (!summary.trim()) throw new Error("Empty Pi summary");
      manager.appendCompaction(summary, null, historyTokens, undefined, false, usage);
    }
    const created = await createAgentSession({ cwd, agentDir, modelRuntime, model, thinkingLevel, sessionManager: manager,
      settingsManager, resourceLoader, tools, customTools: workTreeTools(cwd, prepared.venv) });
    session = created.session;
    const [diagnostic] = created.extensionsResult.errors;
    if (diagnostic) throw new Error(`Pi extension failed to load: ${diagnostic.error}`);
    await session.bindExtensions({});
    if (session.getActiveToolNames().toSorted().join() !== tools.toSorted().join()) {
      throw new Error(`Unexpected tools for ${arm}: ${session.getActiveToolNames().join()}`);
    }
    if (recall) await session.compact("keep:0");
    const { messages } = manager.buildSessionContext();
    const raw = messages.filter((message) => ["user", "assistant", "toolResult"].includes(message.role));
    const summaries = messages.filter((message) => message.role === "compactionSummary");
    if (arm === "full" ? summaries.length : raw.length || summaries.length !== 1) throw new Error(`Unexpected compacted context for ${arm}`);
    const memory = getLatestCompactionEntry(manager.getBranch())?.details?.hybridMemory;
    result.compaction = { contextTokens: contextTokens(messages), summaryChars: summaries[0]?.summary.length ?? 0,
      ...(memory ? { indexStatus: memory.status, indexReason: memory.reason, indexChars: memory.text?.length ?? 0 } : {}) };
    state.phase = "resume";
    session.subscribe((event) => {
      if (event.type !== "tool_execution_start") return;
      result.toolCalls[event.toolName] = (result.toolCalls[event.toolName] ?? 0) + 1;
      if (event.toolName === RECALL) result.recallCalls++;
    });
    const timer = setTimeout(() => { result.timedOut = true; session.abort(); }, timeoutMs);
    try {
      await session.prompt(resumePrompt, { expandPromptTemplates: false });
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    await Promise.all(state.pending);
    session?.dispose();
  }
  result.endReason = result.error ? "error" : result.timedOut ? "timeout" : state.limit
    ?? (state.last?.stopReason === "stop" ? "no-tool" : state.last?.stopReason ?? "no-response");
  result.responses = { work: state.work, recallOnly: state.recallOnly, total: state.total };
  const requests = events.filter((event) => event.type === "model-request");
  const resumeRequests = requests.filter((event) => event.phase === "resume");
  const atCheckpoint = state.checkpoint ? resumeRequests.slice(0, state.checkpoint.requests) : resumeRequests;
  result.atCheckpoint = { reached: Boolean(state.checkpoint),
    responses: state.checkpoint ? { work: state.checkpoint.work, recallOnly: state.checkpoint.recallOnly, total: state.checkpoint.total } : result.responses,
    recallCalls: state.checkpoint ? result.recallCallsAtCheckpoint : result.recallCalls,
    cost: atCheckpoint.reduce((sum, event) => sum + (event.usage?.cost.total ?? 0), 0),
    tokens: atCheckpoint.reduce((sum, event) => sum + (event.usage?.totalTokens ?? 0), 0) };
  delete result.recallCallsAtCheckpoint;
  result.cost = Object.fromEntries(["compact", "resume"].map((phase) => [phase,
    requests.filter((event) => event.phase === phase).reduce((sum, event) => sum + (event.usage?.cost.total ?? 0), 0)]));
  result.tokens = Object.fromEntries(["compact", "resume"].map((phase) => [phase,
    requests.filter((event) => event.phase === phase).reduce((sum, event) => sum + (event.usage?.totalTokens ?? 0), 0)]));
  const judge = async (dir) => {
    try {
      const verdict = await python("judge", iid, dir);
      return { pass: verdict.pass, testError: verdict.error };
    } catch (error) {
      return { pass: false, judgeError: String(error.stderr ?? error).slice(-2000) };
    }
  };
  Object.assign(result.atCheckpoint, state.checkpoint ? await judge(checkpointDir) : {});
  rmSync(checkpointDir, { recursive: true, force: true });
  Object.assign(result, await judge(cwd));
  if (!state.checkpoint) Object.assign(result.atCheckpoint, { pass: result.pass, testError: result.testError, judgeError: result.judgeError });
  result.elapsedMs = performance.now() - started;
  mkdirSync(join(out, "results", iid), { recursive: true });
  writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

async function pool(items, limit, worker) {
  const queue = [...items];
  const results = [];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) results.push(await worker(item));
  }));
  return results;
}

const all = (await python("list")).filter((iid) => !excluded.has(iid));
const instances = values.instances === "all" ? all : values.instances.split(",");
if (instances.some((iid) => !all.includes(iid))) throw new Error("Unknown or excluded instance");
if (values["prepare-only"]) {
  const prepared = await pool(instances, concurrency, async (iid) => {
    try {
      const { checkpointPass, f2p } = await python("prepare", iid, `/compact-bench/e1/work/${iid}.D3`);
      return { iid, checkpointPass, f2p };
    } catch (error) {
      return { iid, error: String(error.stderr ?? error).slice(-2000) };
    }
  });
  writeFileSync(join(out, "prepared.json"), `${JSON.stringify(prepared, null, 2)}\n`);
  console.log(prepared.map(({ iid, checkpointPass, error }) => `${iid}: ${error ? "prepare failed" : `checkpointPass=${checkpointPass}`}`).join("\n"));
  process.exit(0);
}
const preflight = await runtime();
const model = preflight.getModel(provider, modelId);
if (!model || !(await preflight.checkAuth(provider))) throw new Error(`No usable ${provider}/${modelId}`);
await preflight.settleCredentialWrites();
const plan = { provider, model: modelId, effort: thinkingLevel, arms: selectedArms, instances, repeats, checkpointWork, safetyLimit,
  stateBudgetTokens, timeoutMs, resumePrompt, dataRevision: process.env.CB_DATA_REVISION, pricingUsdPerMillion: model.cost };
const planFile = join(out, "plan.json");
if (existsSync(planFile)) {
  const previous = JSON.parse(readFileSync(planFile, "utf8"));
  for (const field of ["provider", "model", "effort", "checkpointWork", "safetyLimit", "stateBudgetTokens", "resumePrompt", "dataRevision"]) {
    if (JSON.stringify(previous[field]) !== JSON.stringify(plan[field])) throw new Error(`Resumed run changes ${field}`);
  }
}
writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`);
console.log(`Code repair: ${instances.length} instances x ${selectedArms.length} arms x ${repeats} repeats`);

const failures = [];
const skipped = [];
const results = (await pool(instances, concurrency, async (iid) => {
  const work = `/compact-bench/e1/work/${iid}.D3`;
  let prepared;
  try {
    prepared = await python("prepare", iid, work);
  } catch (error) {
    failures.push({ iid, error: String(error.stderr ?? error).slice(-2000) });
    console.log(`${iid}: prepare failed`);
    return [];
  }
  if (prepared.checkpointPass) {
    skipped.push(iid);
    console.log(`${iid}: skipped, already passes before resuming`);
    return [];
  }
  const history = JSON.parse(readFileSync(prepared.history, "utf8")).H;
  const offset = instances.indexOf(iid);
  const done = [];
  for (let repeat = 1; repeat <= repeats; repeat++) {
    const order = selectedArms.map((_, i) => selectedArms[(i + offset + repeat) % selectedArms.length]);
    for (const arm of order) {
      const outcome = await runJob({ iid, arm, repeat, prepared, history, model });
      console.log(`${iid} ${arm} r${repeat}: pass=${outcome.pass} pass@${checkpointWork}=${outcome.atCheckpoint.pass} end=${outcome.endReason} work=${outcome.responses.work} recall=${outcome.recallCalls}`);
      done.push(outcome);
    }
  }
  return done;
})).flat();
writeFileSync(join(out, "prepare-failures.json"), `${JSON.stringify(failures, null, 2)}\n`);
writeFileSync(join(out, "skipped-checkpoint-pass.json"), `${JSON.stringify(skipped, null, 2)}\n`);

const summary = Object.fromEntries(selectedArms.map((arm) => {
  const rows = results.filter((row) => row.arm === arm);
  const mean = (list, pick) => list.length ? list.reduce((sum, row) => sum + pick(row), 0) / list.length : null;
  return [arm, { runs: rows.length, passRate: mean(rows, (row) => Number(row.pass)), passRateAtCheckpoint: mean(rows, (row) => Number(row.atCheckpoint.pass)),
    judgeErrors: rows.filter((row) => row.judgeError || row.atCheckpoint.judgeError).length,
    endReasons: rows.reduce((counts, row) => ({ ...counts, [row.endReason]: (counts[row.endReason] ?? 0) + 1 }), {}),
    meanRecallCalls: mean(rows, (row) => row.recallCalls), meanWork: mean(rows, (row) => row.responses.work), meanResponses: mean(rows, (row) => row.responses.total),
    totalCost: rows.reduce((sum, row) => sum + row.cost.compact + row.cost.resume, 0) }];
}));
writeFileSync(join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
