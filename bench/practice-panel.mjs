import { setTimeout as delay } from 'node:timers/promises';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { flashPricing } from './ollama-pricing.mjs';
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { assertMockMemoryIndex, compactbench, positiveInt, summarize } from "./practice.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const timeoutMs = 600_000;
const stateIndexBudgetTokens = 8000;

function phaseQueue(limit) {
  const queue = [];
  let active = 0;
  let peak = 0;
  function drain() {
    while (active < limit && queue.length) {
      const { work, resolve, reject } = queue.shift();
      active++;
      peak = Math.max(peak, active);
      Promise.resolve().then(work).then(resolve, reject).finally(() => {
        active--;
        drain();
      });
    }
  }
  return {
    schedule(work) { return new Promise((resolve, reject) => { queue.push({ work, resolve, reject }); drain(); }); },
    get peak() { return peak; },
  };
}

async function runCases(cases, runTogether, work) {
  let next = 0;
  let failed = false;
  const results = [];
  await runTogether(Array.from({ length: Math.min(6, cases.length) }, async () => {
    while (!failed && next < cases.length) {
      const index = next++;
      try {
        results[index] = await work(cases[index]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }));
  return results;
}

function saveCaseInput(runDir, input) {
  const path = join(runDir, "score-input.json");
  writeFileSync(`${path}.part`, JSON.stringify(input));
  renameSync(`${path}.part`, path);
  return path;
}

function distribution(values) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    mean, min: Math.min(...values), max: Math.max(...values),
    sampleSd: values.length < 2 ? null
      : Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1)),
    values,
  };
}

function healthy({ rateLimitRate, retryRate }) {
  return rateLimitRate <= 0.01 && retryRate <= 0.02;
}

async function main() {
  const { values } = parseArgs({ options: {
    "dry-run": { type: "boolean" }, "provider": { type: "string" },
    "repeats": { type: "string", default: "3" },
    "all-cases": { type: "boolean" }, "prompt-comparison": { type: "boolean" }, "index-comparison": { type: "boolean" },
    "evidence-guidance-followup": { type: "boolean" }, "evidence-guidance-panel": { type: "boolean" }, "full-index-finalist": { type: "boolean" }, "answer-experiment": { type: "string" }, "replay-incremental": { type: "string" }, "incremental-against": { type: "string" }, "event-index-only": { type: "boolean" }, "event-index-comparison": { type: "boolean" }, "include-baselines": { type: "boolean" }, "recall-guidance-comparison": { type: "boolean" },
    'replay-state-only': { type: 'string' }, 'state-index': { type: 'boolean' }, 'index-maintenance': { type: 'boolean' }, 'vcc-only': { type: 'boolean' }, 'retain-none': { type: 'boolean' }, 'index-budget': { type: 'string' }, 'replay-summary-only': { type: 'string' }, 'pi-summary-recall': { type: 'boolean' }, 'summary-only': { type: 'boolean' }, 'matrix-model': { type: 'string' }, 'matrix-stage': { type: 'string' }, 'matrix-count': { type: 'string' }, 'reuse-first': { type: 'string' },
    "concurrency": { type: "string" },
    "trial-concurrency": { type: "string" },
  } });
  const dryRun = Boolean(values["dry-run"]);
  const allCases = Boolean(values["all-cases"]);
  const promptComparison = Boolean(values["prompt-comparison"]);
  const indexComparison = Boolean(values["index-comparison"]);
  const recallGuidanceComparison = Boolean(values["recall-guidance-comparison"]);
  if (promptComparison && (allCases || indexComparison)) {
    throw new Error("--prompt-comparison cannot be combined with --all-cases or --index-comparison");
  }
  if (recallGuidanceComparison && (allCases || promptComparison || indexComparison)) {
    throw new Error("--recall-guidance-comparison requires the six-case panel and cannot be combined with other comparison modes");
  }
  const eventOnly = Boolean(values["event-index-only"]);
  if (eventOnly && values["event-index-comparison"]) throw new Error("Choose either --event-index-only or --event-index-comparison");
  const eventIndexComparison = eventOnly || Boolean(values["event-index-comparison"]);
  if (eventIndexComparison && (allCases || promptComparison || indexComparison || recallGuidanceComparison)) {
    throw new Error("--event-index-comparison requires the six-case panel and cannot be combined with other comparison modes");
  }
  const finalist = Boolean(values['full-index-finalist']);
  if (finalist && (allCases || indexComparison || promptComparison || recallGuidanceComparison || eventIndexComparison || values['incremental-against'] || values['include-baselines'])) throw new Error('--full-index-finalist is a standalone three-method panel');
  const experiment = values['answer-experiment'];
  if (experiment && (!['stock', 'direct', 'serial', 'stagger'].includes(experiment) || !values['replay-incremental'] || finalist || allCases || indexComparison || promptComparison || recallGuidanceComparison || eventIndexComparison || values['include-baselines'] || values['incremental-against'])) throw new Error('--answer-experiment stock|direct|serial|stagger requires standalone --replay-incremental');
  const followup = Boolean(values['evidence-guidance-followup']);
  if (followup && values['evidence-guidance-panel']) throw new Error('Choose one evidence guidance panel');
  const guidancePanel = followup || Boolean(values['evidence-guidance-panel']);
  if (guidancePanel && (finalist || allCases || indexComparison || promptComparison || recallGuidanceComparison || eventIndexComparison || experiment || values['include-baselines'] || values['replay-incremental'] || values['incremental-against'])) throw new Error('--evidence-guidance-panel is standalone');
  const referenceDir = values["incremental-against"];
  if (referenceDir && (allCases || indexComparison || promptComparison || recallGuidanceComparison || eventIndexComparison || values["include-baselines"])) throw new Error("--incremental-against is a standalone six-case comparison");
  const includeBaselines = Boolean(values["include-baselines"]);
  if (includeBaselines && !indexComparison && !eventOnly) throw new Error("--include-baselines requires --index-comparison or --event-index-only");
  const matrix = values['matrix-model'];
  const stage = values['matrix-stage'];
  const reuseFirst = values['reuse-first'];
  if (reuseFirst && stage !== 'all') throw new Error('--reuse-first requires --matrix-stage all');
  if ((matrix || stage) && (!['luna','flash','terra'].includes(matrix) || !['first','rest','all'].includes(stage) || (stage !== 'all' && values.repeats !== '1') || values.provider || includeBaselines || referenceDir || guidancePanel || finalist || allCases || experiment || promptComparison || indexComparison || recallGuidanceComparison || eventIndexComparison || values['replay-incremental'])) throw new Error('Use standalone --matrix-model luna|flash|terra --matrix-stage first|rest|all (first/rest require --repeats 1)');
  if (values['matrix-count'] && stage !== 'first') throw new Error('--matrix-count requires --matrix-stage first');
  const matrixCount = positiveInt(values['matrix-count'] ?? '1', '--matrix-count');
  const thinkingLevel = matrix === 'luna' ? 'medium' : 'low';
  const baselines = { vanilla: ["vanilla"], vcc: ["vcc"] };
  const summaryOnly = Boolean(values['summary-only']);
  if (summaryOnly && (!matrix || reuseFirst)) throw new Error('--summary-only requires a fresh matrix run');
  const nativeRecall = Boolean(values['pi-summary-recall']);
  const summaryReplay = values['replay-summary-only'];
  if (summaryReplay && !nativeRecall) throw new Error('--replay-summary-only requires --pi-summary-recall');
  if (matrixCount > 1 && (nativeRecall || reuseFirst)) throw new Error('--matrix-count above 1 cannot be combined with --pi-summary-recall or --reuse-first');
  if (nativeRecall && (!matrix || stage !== 'first' || summaryOnly || reuseFirst)) throw new Error('--pi-summary-recall requires a fresh single-case matrix run');
  const stateIndex = Boolean(values['state-index']);
  if (stateIndex && (!matrix || summaryOnly || nativeRecall || reuseFirst)) throw new Error('--state-index requires a fresh matrix run');
  const indexMaintenance = Boolean(values['index-maintenance']);
  if (indexMaintenance && (!matrix || summaryOnly || nativeRecall || reuseFirst || stateIndex)) throw new Error('--index-maintenance requires a fresh matrix run');
  const withStateIndex = stateIndex || indexMaintenance;
  const vccOnly = Boolean(values['vcc-only']);
  if (vccOnly && (!matrix || summaryOnly || nativeRecall || reuseFirst || withStateIndex)) throw new Error('--vcc-only requires a fresh matrix run');
  const retainNone = Boolean(values['retain-none']);
  if (retainNone && !withStateIndex && !vccOnly) throw new Error('--retain-none requires --state-index, --index-maintenance or --vcc-only');
  if (values['index-budget'] && !withStateIndex) throw new Error('--index-budget requires --state-index or --index-maintenance');
  const indexBudgetTokens = withStateIndex ? positiveInt(values['index-budget'] ?? String(stateIndexBudgetTokens), '--index-budget') : undefined;
  const stateReplay = values['replay-state-only'];
  if (stateReplay && (!stateIndex || !retainNone || values['replay-incremental'] || summaryReplay)) throw new Error('--replay-state-only requires --state-index --retain-none');
  const groups = nativeRecall ? { 'pi-summary-recall': ['pi-summary-recall'] } : summaryOnly ? { vanilla: ['vanilla'] } : vccOnly ? { vcc: ['vcc'] } : stateIndex ? { 'hybrid-index-state': [stateReplay ? 'C-state-only' : 'C-state'] } : indexMaintenance ? { 'hybrid-index-incremental': ['C-evidence-guided'], 'hybrid-index-state': ['C-state'] } : matrix ? { ...baselines, 'hybrid-index-incremental': ['C-incremental', 'C-evidence-guided'] }
    : indexComparison ? { ...(allCases || includeBaselines ? baselines : {}), hybrid: ["C"], "hybrid-index": ["C-index"] }
    : guidancePanel ? { 'hybrid-index-incremental': ['C-incremental', 'C-evidence-guided'] }
    : finalist ? { ...baselines, 'hybrid-index-incremental': ['C-incremental'] }
    : referenceDir || experiment ? { "hybrid-index-incremental": ["C-incremental"] }
    : eventOnly ? { ...(includeBaselines ? baselines : {}), "hybrid-index-event": ["C-event-stock"] }
    : eventIndexComparison ? { "hybrid-index": ["C-index-stock"], "hybrid-index-event": ["C-event-stock"] }
    : promptComparison ? { hybrid: ["A", "C"], "hybrid-prime": ["A'", "C'"] }
    : recallGuidanceComparison ? { hybrid: ["C", "C-stock"], "hybrid-index": ["C-index", "C-index-stock"] }
    : { ...baselines, hybrid: ["A", "B", "C"] };
  const compactMethods = Object.keys(groups);
  const compactionByMethod = Object.fromEntries(Object.entries(groups)
    .flatMap(([compact, methods]) => methods.map((method) => [method, compact])));
  const methods = Object.keys(compactionByMethod);
  const provider = matrix ? (matrix === 'flash' ? 'ollama-cloud' : 'openai') : values.provider ?? (dryRun ? "openai" : undefined);
  const ollama = provider === "ollama-cloud";
  if (!ollama && !["openai", "openai-codex"].includes(provider)) throw new Error("--provider must be openai, openai-codex or ollama-cloud");
  const modelId = ollama ? 'deepseek-v4.1-flash:1017' : matrix === 'luna' ? 'gpt-6-luna' : 'gpt-6.1-terra';
  const ollamaKey = ollama && !dryRun ? process.env.OLLAMA_CLOUD_KEY ?? parseEnv(readFileSync(join(root, ".env"), "utf8")).OLLAMA_CLOUD_KEY : undefined;
  if (ollama && !dryRun && !ollamaKey) throw new Error("Missing OLLAMA_CLOUD_KEY");
  const repeats = positiveInt(values.repeats, "--repeats");
  const fixedConcurrency = matrix || guidancePanel || experiment || finalist || referenceDir || allCases || promptComparison || indexComparison || recallGuidanceComparison || eventIndexComparison;
  const initial = positiveInt(values.concurrency ?? (fixedConcurrency ? "10" : "20"), "--concurrency");
  const trial = positiveInt(values["trial-concurrency"] ?? (fixedConcurrency ? String(initial) : "30"), "--trial-concurrency");
  const stateDir = join(root, ".bench");
  mkdirSync(stateDir, { recursive: true });
  const runDir = mkdtempSync(join(stateDir, "practice-panel-"));
  const agentDir = dryRun ? join(runDir, "agent") : join(stateDir, "pi");
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_VCC_CONFIG_PATH = join(runDir, "pi-vcc-config.json");
  if (nativeRecall) writeFileSync(process.env.PI_VCC_CONFIG_PATH, JSON.stringify({ overrideDefaultCompaction: false }));
  delete process.env.PI_PACKAGE_DIR;
  const fullSet = matrix || allCases ? ['0', '1', '2'].flatMap(shard => compactbench('prepare-shard', undefined, shard)) : [];
  const cases = matrix ? (stage === 'first' ? fullSet.slice(0, matrixCount) : stage === 'rest' ? fullSet.slice(1) : fullSet) : allCases
    ? fullSet
    : compactbench(followup ? 'prepare-guidance-followup' : guidancePanel ? 'prepare-guidance-panel' : 'prepare-panel');
  if (new Set(cases.map(({ caseId }) => caseId)).size !== cases.length || (allCases || stage === 'all') && cases.length !== 48) {
    throw new Error("Practice case list does not match its scope");
  }
  if (referenceDir) {
    const ref = JSON.parse(readFileSync(join(referenceDir, "report.json"), "utf8"));
    if (!ref.results["C-event-stock"] || ref.indexOutput !== "plain-text" || ref.repeats !== repeats || ref.model !== modelId || ref.provider !== provider || ref.effort !== thinkingLevel || ref.dryRun !== dryRun || ref.concurrency.initial !== initial || ref.concurrency.trial !== trial || ref.cases.map(c => c.caseId).join() !== cases.map(c => c.caseId).join()) throw new Error("Incompatible full-rewrite reference run");
  }
  const replayDir = stateReplay ?? summaryReplay ?? values['replay-incremental'];
  if (stateReplay) {
    const src = JSON.parse(readFileSync(join(stateReplay, 'plan.json'), 'utf8'));
    if (src.replayDir || src.retainedRawMessages !== 0 || src.indexBudgetTokens !== 8000 || indexBudgetTokens !== 8000 || src.indexExposure !== 'latest-rewrite' || src.model !== modelId || src.provider !== provider || src.effort !== thinkingLevel || src.dryRun !== dryRun || src.repeats < repeats || cases.some((c,i) => c.caseId !== src.cases[i]?.caseId)) throw new Error('Incompatible state-only replay source');
  } else if (summaryReplay) {
    const src = JSON.parse(readFileSync(join(replayDir, 'report.json'), 'utf8'));
    if (!src.summaryOnly || src.replayDir || src.dryRun !== dryRun || src.provider !== provider || src.model !== modelId || src.effort !== thinkingLevel || src.cases[0].caseId !== cases[0].caseId) throw new Error('Incompatible summary-only replay source');
  } else if (replayDir) {
    const src = JSON.parse(readFileSync(join(replayDir, 'report.json'), 'utf8'));
    if ((experiment ? src.indexExposure !== 'all-in-order' : !referenceDir || src.referenceDir !== referenceDir) || src.replayDir || src.dryRun !== dryRun || src.model !== modelId || src.provider !== provider || src.effort !== thinkingLevel || src.repeats !== repeats || !src.results['C-incremental']) throw new Error('Incompatible incremental replay source');
  }
  const scope = stage === 'all' ? 'all' : matrix ? `matrix-${stage}` : allCases ? 'all' : followup ? 'guidance-followup' : guidancePanel ? 'guidance' : 'panel';
  const plan = { dryRun, summaryOnly, ...(retainNone ? { retainedRawMessages: 0 } : {}), experiment, referenceDir, replayDir, ...(matrix ? {matrix, matrixCount, effectiveThinking: thinkingLevel, reuseFirst} : {}), ...(nativeRecall ? { overrideDefaultCompaction: false, indexExposure: 'none', ...(summaryReplay ? { retainedRawMessages: 0 } : {}) } : summaryOnly ? { retainedRawMessages: 0, indexExposure: 'none' } : vccOnly ? { indexExposure: 'none' } : stateIndex ? { indexExposure: 'latest-rewrite', indexBudgetTokens } : indexMaintenance ? { indexExposure: { 'C-evidence-guided': 'all-in-order', 'C-state': 'latest-rewrite' }, indexBudgetTokens } : matrix || referenceDir || finalist || experiment || guidancePanel ? { indexExposure: 'all-in-order' } : {}), indexOutput: summaryOnly || nativeRecall ? null : "plain-text", eventOnly, scope, promptComparison, indexComparison, recallGuidanceComparison, eventIndexComparison, compactionByMethod, provider, model: modelId,
    effort: thinkingLevel, ...(ollama ? { costEstimatesAvailable: !dryRun, pricingUsdPerMillion: flashPricing } : {}), repeats, timeoutMs, concurrency: { initial, trial },
    cases: cases.map(({ caseId, cycles }) => ({ caseId, compactions: cycles.length,
      batches: cycles.reduce((sum, cycle) => sum + cycle.batches.length, 0) })),
  };
  let reused;
  if (reuseFirst) {
    const src = JSON.parse(readFileSync(join(reuseFirst, 'report.json'), 'utf8'));
    const same = ['model','provider','effort','dryRun','indexExposure','concurrency','compactionByMethod','timeoutMs'].every(k => JSON.stringify(plan[k]) === JSON.stringify(src[k]));
    if (!same || src.summaryOnly || src.scope !== 'matrix-first' || src.repeats !== 1 || JSON.stringify(src.cases) !== JSON.stringify(plan.cases.slice(0, 1))) throw new Error('Incompatible pilot');
    reused = { input: JSON.parse(readFileSync(join(reuseFirst, 'repeat-1', cases[0].caseId, 'score-input.json'), 'utf8')),
      events: readFileSync(join(reuseFirst, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(e => e.caseId === cases[0].caseId) };
    if (!reused.events.some(e => e.type === 'case-end') || methods.some(m => Object.keys(reused.input[m].answers).length !== plan.cases[0].batches)) throw new Error('Incomplete pilot');
  }
  writeFileSync(join(runDir, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
  console.log(`Practice panel: ${runDir}`);
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { runGuidanceVariants, runTogether } = await import("./pi-baseline.mjs");
  const authPath = join(agentDir, "auth.json");
  async function runtime() {
    const instance = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
    if (ollama) {
      instance.registerProvider(provider, { baseUrl: "https://ollama.com/v1", api: "openai-completions", models: [{
        id: modelId, name: modelId, input: ["text"], reasoning: true, thinkingLevelMap: { [thinkingLevel]: thinkingLevel },
        contextWindow: 1048576, maxTokens: 32768, cost: flashPricing.peak,
        compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: false, supportsReasoningEffort: true },
      }] });
      if (ollamaKey) await instance.setRuntimeApiKey(provider, ollamaKey);
    }
    if (dryRun) await instance.setRuntimeApiKey(provider, "offline-pilot-placeholder");
    return instance;
  }
  const preflight = await runtime();
  let model;
  try {
    if (!dryRun && !(await preflight.checkAuth(provider))) throw new Error(`No usable ${provider} credentials for .bench/pi`);
    model = preflight.getModel(provider, modelId);
    if (!model) throw new Error(`Pi catalog does not contain ${provider}/${modelId}`);
  } finally {
    await preflight.settleCredentialWrites();
  }
  const eventsFile = join(runDir, "events.jsonl");
  const writeEvent = (event) => appendFileSync(eventsFile, `${JSON.stringify(event)}\n`);
  writeEvent({ type: "run-start", at: new Date().toISOString(), ...plan, unitPricesUsdPerMillion: ollama ? flashPricing : model.cost });
  const started = performance.now();
  const completed = [];
  let limit = initial;
  for (let repeat = 1; repeat <= repeats; repeat++) {
    if (stateReplay) {
      const sourceResult = join(stateReplay, `repeat-${repeat}.json`);
      const deadline = Date.now() + 2 * 60 * 60 * 1000;
      while (!existsSync(sourceResult)) {
        if (Date.now() >= deadline) throw new Error(`Missing completed replay source: ${sourceResult}`);
        await delay(5000);
      }
    }
    const queue = phaseQueue(limit);
    const records = [];
    const repeatStarted = performance.now();
    const record = (event) => { records.push(event); writeEvent({ ...event, repeat }); };
    record({ type: "repeat-start", concurrency: limit, at: new Date().toISOString() });
    console.log(`Repeat ${repeat}/${repeats}: ${limit} concurrent phases`);
    const casePaths = await runCases(cases, runTogether, async (practice) => {
      const runtimes = [];
      async function createModelRuntime() {
        const instance = await runtime();
        runtimes.push(instance);
        return instance;
      }
      const caseDir = join(runDir, `repeat-${repeat}`, practice.caseId);
      if (repeat === 1 && reused && practice.caseId === cases[0].caseId) {
        mkdirSync(caseDir, {recursive:true});
        const path = saveCaseInput(caseDir, reused.input);
        for (const event of reused.events) record({ ...event, reusedFrom: reuseFirst });
        return [practice.caseId, path];
      }
      const common = { summaryOnly, retainNone, replayCaseDir: replayDir && join(replayDir, `repeat-${repeat}`, practice.caseId), practice, model, createModelRuntime, agentDir, runDir: caseDir,
        validateEffort: matrix && !dryRun ? thinkingLevel : undefined, orderOffset: matrix ? (cases.indexOf(practice) + repeat - 1 + (stage === 'rest' ? 1 : 0)) : undefined,
        thinkingLevel, dryRun, timeoutMs, concurrency: experiment === 'serial' ? 1 : 3, direct: experiment === 'direct', stagger: experiment === 'stagger', record, schedule: queue.schedule };
      try {
        const arms = await runTogether(Object.entries(groups).map(([method, variants]) =>
          runGuidanceVariants({ ...common, indexBudgetTokens: method === 'hybrid-index-state' ? indexBudgetTokens : undefined }, method, variants)));
        const input = Object.assign({}, ...arms);
        if (stateReplay) {
          const src = JSON.parse(readFileSync(join(common.replayCaseDir, 'score-input.json'), 'utf8'))['C-state'].contexts;
          for (const { cycle } of practice.cycles) {
            const original = src[cycle], actual = input['C-state-only'].contexts[cycle];
            if (original.length !== 2 || actual?.length !== 1 || !actual[0].content?.[0]?.text?.startsWith('[Evidence Index]\n') || JSON.stringify(actual[0]) !== JSON.stringify(original[1])) throw new Error('State-only context does not match the saved state');
          }
        } else if (summaryReplay) {
          const ref = JSON.parse(readFileSync(join(common.replayCaseDir, 'score-input.json'), 'utf8')).vanilla.contexts;
          if (JSON.stringify(ref) !== JSON.stringify(input['pi-summary-recall'].contexts)) throw new Error('Replay changed the summary-only context');
        } else if (replayDir) {
          const src = JSON.parse(readFileSync(join(common.replayCaseDir, 'score-input.json'), 'utf8'))['C-incremental'].contexts;
          const withoutIndex = msgs => msgs.filter(m => !m.content?.[0]?.text?.startsWith('[Evidence Index]\n'));
          for (const [cycle, msgs] of Object.entries(input['C-incremental'].contexts)) {
            if (experiment ? JSON.stringify(src[cycle]) !== JSON.stringify(msgs) : JSON.stringify(withoutIndex(src[cycle])) !== JSON.stringify(withoutIndex(msgs))) throw new Error('Replay changed non-index context');
          }
        }
        if (matrix || guidancePanel || (dryRun && recallGuidanceComparison)) {
          for (const [guided, stock] of Object.values(groups).filter(v => v.length === 2)) {
            if (JSON.stringify(input[guided].contexts) !== JSON.stringify(input[stock].contexts)) {
              throw new Error(`${guided} and ${stock} must share the same compaction context`);
            }
          }
        }
        if (summaryOnly && (Object.keys(input.vanilla.contexts).length !== practice.cycles.length || Object.values(input.vanilla.contexts).some(messages => messages.length !== 1))) throw new Error(`Missing summary-only contexts for ${practice.caseId}`);
        const path = saveCaseInput(caseDir, input);
        record({ type: "case-end", caseId: practice.caseId, at: new Date().toISOString() });
        console.log(`Repeat ${repeat}: finished ${practice.caseId}`);
        return [practice.caseId, path];
      } finally {
        await runTogether(runtimes.map((instance) => instance.settleCredentialWrites()));
      }
    });
    const wallElapsedMs = performance.now() - repeatStarted;
    const scores = compactbench("evaluate-files", Object.fromEntries(casePaths), scope);
    if (Object.keys(scores.cases).length !== cases.length) throw new Error('The scorer did not score every case that ran');
    const select = (method, rows = records) => rows.filter((event) => event.method === method);
    const requests = records.filter((event) => event.type === "model-request");
    const costWithoutCache = rows => rows.reduce((total, e) => {
      if (!e.usage) return total;
      const n = e.usage.input + e.usage.cacheRead + e.usage.cacheWrite;
      const utc = new Date(e.requestStartedAt);
      const peak = utc.getUTCDay() > 0 && utc.getUTCDay() < 6 && utc.getUTCHours() >= 12 && utc.getUTCHours() < 18;
      const prices = ollama ? flashPricing[peak ? 'peak' : 'offPeak'] : (model.cost.tiers ?? []).filter(t => n > t.inputTokensAbove).at(-1) ?? model.cost;
      return total + (n * prices.input + e.usage.output * prices.output) / 1e6;
    }, 0);
    const rateLimits = requests.filter((event) => event.rateLimited).length;
    const retries = requests.filter((event) => event.retry).length;
    const compact = Object.fromEntries(compactMethods.map((method) => [method, summarize(select(method), "compact")]));
    const results = Object.fromEntries(methods.map((method) => {
      const answer = summarize(select(method), "answer");
      const withCompaction = compact[compactionByMethod[method]];
      return [method, { score: scores.scores[method], answer,
        ...(matrix ? { totalWithoutCacheUsd: costWithoutCache(requests.filter(e => e.phase === 'answer' ? e.method === method : e.phase === 'compact' && e.method === compactionByMethod[method])) } : {}),
        totalElapsedMs: withCompaction.elapsedMs + answer.elapsedMs,
        totalEstimatedCostUsd: withCompaction.estimatedCostUsd + answer.estimatedCostUsd,
      }];
    }));
    const byCase = Object.fromEntries(Object.entries(scores.cases).map(([caseId, caseScores]) => {
      const selected = records.filter((event) => event.caseId === caseId);
      return [caseId, { compact: Object.fromEntries(compactMethods.map((method) => [method, summarize(select(method, selected), "compact")])),
        methods: Object.fromEntries(methods.map((method) => [method, {
          ...caseScores[method], answer: summarize(select(method, selected), "answer"),
        }])) }];
    }));
    const finished = { repeat, concurrency: limit, peakConcurrentPhases: queue.peak, wallElapsedMs, modelCalls: requests.length,
      responsesPerSecond: requests.filter((event) => event.countedResponse).length / (wallElapsedMs / 1000),
      rateLimits, retries, rateLimitRate: rateLimits / requests.length, retryRate: retries / requests.length,
      actualEstimatedCostUsd: Object.values(compact).reduce((sum, phase) => sum + phase.estimatedCostUsd, 0)
        + Object.values(results).reduce((sum, result) => sum + result.answer.estimatedCostUsd, 0),
      compact, results, cases: byCase,
    };
    if (dryRun) {
      const planCompactions = plan.cases.reduce((sum, c) => sum + c.compactions, 0);
      const planBatches = plan.cases.reduce((sum, c) => sum + c.batches, 0);
      for (const method of compactMethods.filter((method) => method.startsWith("hybrid"))) {
        if (!replayDir) assertMockMemoryIndex(compact[method], plan.cases.length);
      }
      const indexNoRecallBatches = cases.filter(({ cycles }) => cycles[0].batches.length > 1).length;
      const indexMethods = methods.filter((method) => compactionByMethod[method].startsWith("hybrid-index"));
      const expectedRecallCalls = (method) => method === "vanilla" ? 0
        : indexMethods.includes(method) ? planBatches - indexNoRecallBatches : planBatches;
      if (Object.values(compact).some((phase) => phase.completed !== (replayDir ? 0 : planCompactions))
        || methods.some((method) => results[method].answer.completed !== planBatches
          || results[method].answer.recallCalls !== expectedRecallCalls(method)
          || results[method].answer.recallFailures !== 0)) throw new Error("Panel dry run did not verify every compact, answer and recall");
      const fallbackBatches = cases.flatMap(({ cycles }) => cycles.filter(({ cycle }) => cycle === 1 || cycle === 2))
        .reduce((sum, { batches }) => sum + batches.length, 0);
      for (const method of indexMethods) {
        const { recallRoutes, firstExpandBatches } = results[method].answer;
        const expectedSearch = ['C-incremental', 'C-evidence-guided', 'C-state', 'C-state-only'].includes(method) ? 0 : fallbackBatches;
        if (recallRoutes.search !== expectedSearch || recallRoutes.other !== 0
          || firstExpandBatches !== expectedRecallCalls(method) - expectedSearch) {
          throw new Error(`${method} did not verify direct expansion, search fallback and answer without recall`);
        }
      }
    }
    completed.push(finished);
    writeFileSync(join(runDir, `repeat-${repeat}.json`), `${JSON.stringify(finished, null, 2)}\n`);
    record({ type: "repeat-end", wallElapsedMs, peakConcurrentPhases: queue.peak, rateLimits, retries, at: new Date().toISOString() });
    console.log(`Repeat ${repeat}: ${Object.entries(results).map(([method, r]) => `${method} ${r.score.toFixed(2)}`).join(" / ")}`);
    if (!dryRun && repeat === 1 && trial > initial && healthy(finished)) limit = trial;
    if (repeat === 2 && limit > initial && (!healthy(finished) || finished.responsesPerSecond <= completed[0].responsesPerSecond)) limit = initial;
  }
  const report = { ...plan, wallElapsedMs: performance.now() - started,
    actualEstimatedCostUsd: completed.reduce((sum, repeat) => sum + repeat.actualEstimatedCostUsd, 0),
    results: Object.fromEntries(methods.map((method) => {
      const results = completed.map((repeat) => repeat.results[method]);
      return [method, { score: distribution(results.map((r) => r.score)),
        recallCalls: distribution(results.map((r) => r.answer.recallCalls)),
        recallRoutes: Object.fromEntries(["search", "expand", "other"].map((route) =>
          [route, distribution(results.map((r) => r.answer.recallRoutes[route]))])),
        firstExpandBatches: distribution(results.map((r) => r.answer.firstExpandBatches)),
        totalElapsedMs: distribution(results.map((r) => r.totalElapsedMs)),
        totalEstimatedCostUsd: distribution(results.map((r) => r.totalEstimatedCostUsd)),
        ...(matrix ? {totalWithoutCacheUsd: distribution(results.map(r => r.totalWithoutCacheUsd))} : {}),
        completedBatches: results.reduce((sum, r) => sum + r.answer.completed, 0),
        timeouts: results.reduce((sum, r) => sum + r.answer.timeouts, 0),
      }];
    })), repeatReports: completed,
  };
  writeFileSync(join(runDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Practice panel report: ${join(runDir, "report.json")}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
