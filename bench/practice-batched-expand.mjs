import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { compactbench } from './practice.mjs';
import { flashPricing } from './ollama-pricing.mjs';

const source = resolve(process.argv[2]);
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const lines = path => readFileSync(path, 'utf8').trimEnd().split(/\r?\n/).map(JSON.parse);
const src = json(join(source, 'report.json'));
const practice = compactbench('prepare');
const method = 'C-evidence-guided', compact = 'hybrid-index-incremental';
assert.equal(src.scope, 'matrix-first');
assert.equal(src.cases.length, 1);
assert.equal(src.cases[0].caseId, practice.caseId);
assert.equal(src.repeats, 1);
assert(!src.dryRun && !src.replayDir);
assert.equal(src.model, 'deepseek-v4.1-flash:1017');
assert.equal(src.provider, 'ollama-cloud');
assert.equal(src.effort, 'low');
const extraGuidance = 'When you already know multiple source references that you independently need, expand them together in one call. If a later lookup depends on what you find first, look them up in sequence.';
const agentDir = resolve('.bench/pi');
const dir = mkdtempSync(resolve('.bench/expand-pilot-'));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = '1';
process.env.PI_VCC_CONFIG_PATH = join(dir, 'pi-vcc-config.json');
copyFileSync(join(source, 'pi-vcc-config.json'), process.env.PI_VCC_CONFIG_PATH);
const replayCaseDir = join(source, 'repeat-1', practice.caseId);
const ref = json(join(replayCaseDir, 'score-input.json'))[method];
const key = process.env.OLLAMA_CLOUD_KEY ?? parseEnv(readFileSync('.env', 'utf8')).OLLAMA_CLOUD_KEY;
assert(key, 'Missing Ollama Cloud credentials');
const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
const { getCurrentTools } = await import('@earendil-works/pi-ai');
const { runGuidanceVariants } = await import('./pi-baseline.mjs');
const runtimes = [], events = [];
async function runtime() {
  const r = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: null, refreshOnCreate: false });
  runtimes.push(r);
  r.registerProvider(src.provider, { baseUrl: 'https://ollama.com/v1', api: 'openai-completions', models: [{
    id: src.model, name: src.model, input: ['text'], reasoning: true, thinkingLevelMap: { low: 'low' }, contextWindow: 1048576, maxTokens: 32768, cost: flashPricing.peak,
    compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: false, supportsReasoningEffort: true },
  }] });
  await r.setRuntimeApiKey(src.provider, key);
  const stream = r.streamSimple.bind(r);
  r.streamSimple = (model, ctx, opts) => {
    assert(getCurrentTools(ctx.messages).find(t => t.name === 'vcc_recall')?.description.includes(extraGuidance));
    return stream(model, ctx, opts);
  };
  return r;
}
function metrics(rows, sessions, batched) {
  const a = rows.filter(e => e.phase === 'answer' && e.method === method && e.caseId === practice.caseId);
  const requests = a.filter(e => e.type === 'model-request');
  const phases = a.filter(e => e.type === 'phase-end');
  assert.equal(phases.length, src.cases[0].batches);
  assert(phases.every(e => e.status === 'ok'));
  let inputs = 0, outputs = 0;
  for (const e of requests) { assert(e.usage); inputs += e.usage.input + e.usage.cacheRead + e.usage.cacheWrite; outputs += e.usage.output; }
  let batchExpands = 0, expands = 0, refs = 0, recalls = 0, forks = 0;
  for (const f of readdirSync(sessions).filter(f => f.endsWith('.jsonl'))) {
    const s = lines(join(sessions, f));
    if (!s[0].parentSession) continue;
    const msgs = s.slice(s.findLastIndex(e => e.type === 'compaction') + 1).map(e => e.message).filter(Boolean);
    const tool = msgs.find(m => m.role === 'system')?.toolsAdded?.find(t => t.name === 'vcc_recall');
    if (!tool?.description.startsWith('For each question, use the evidence already in view.')) continue;
    assert.equal(tool.description.includes(extraGuidance), batched);
    forks++;
    for (const m of msgs.filter(m => m.role === 'assistant')) for (const p of m.content.filter(p => p.type === 'toolCall' && p.name === 'vcc_recall')) {
      recalls++;
      if (p.arguments.expand?.length) { expands++; const count = new Set(p.arguments.expand).size; refs += count; if (count > 1) batchExpands++; }
    }
  }
  assert.equal(forks, phases.length);
  assert.equal(recalls, phases.reduce((s,e)=>s+e.recallCalls,0));
  return { calls: requests.length, inputs, outputs, recalls, expands, batchExpands, refs };
}
const plan = { source, caseId: practice.caseId, extraGuidance, model: src.model, effort: src.effort, repeats: 1 };
writeFileSync(join(dir,'plan.json'), JSON.stringify(plan,null,2));
console.log(dir, practice.caseId);
try {
  const before = metrics(lines(join(source,'events.jsonl')), join(replayCaseDir,compact), false);
  const model = (await runtime()).getModel(src.provider, src.model);
  const record = e => { events.push(e); appendFileSync(join(dir,'events.jsonl'), JSON.stringify(e)+'\n'); };
  const result = (await runGuidanceVariants({ practice, model, createModelRuntime: runtime, agentDir, runDir: dir, thinkingLevel: src.effort,
    dryRun: false, concurrency: 3, record, timeoutMs: src.timeoutMs, replayCaseDir, validateEffort: src.effort, extraGuidance }, compact, [method]))[method];
  assert.deepEqual(result.contexts, ref.contexts);
  assert(!events.some(e => e.type === 'model-request' && e.phase === 'compact'));
  writeFileSync(join(dir,'score-input.json'),JSON.stringify(result));
  const after = metrics(events,join(dir,compact),true);
  const scores = compactbench('evaluate',{baseline:ref,candidate:result});
  const report = { ...plan, baseline:{ ...before, ...scores.baseline },candidate:{ ...after, ...scores.candidate } };
  writeFileSync(join(dir,'report.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report));
} finally { await Promise.all(runtimes.map(r => r.settleCredentialWrites())); }
