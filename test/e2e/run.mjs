// node test/e2e/run.mjs --model openai/gpt-6.1-terra:medium [--scenarios 1,2,3] [--compact-at 45000] [--concurrency 4] [--out DIR]
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { cliPath, PiSession, prepareAgent, returnCredentials, running, stagePackage, updateSettings } from "./harness.mjs";
import { fillerPrompt } from "./material.mjs";
import { scenarios } from "./scenarios.mjs";
import { renderTranscript } from "./transcript.mjs";

const { values } = parseArgs({
  options: {
    model: { type: "string", multiple: true },
    scenarios: { type: "string", default: Object.keys(scenarios).join(",") },
    "compact-at": { type: "string", default: "45000" },
    concurrency: { type: "string", default: "4" },
    out: { type: "string" },
  },
});
if (!values.model?.length) {
  console.error("Usage: node test/e2e/run.mjs --model provider/id[:thinking] [--model ...] [--scenarios 1,2] [--compact-at N] [--concurrency N] [--out DIR]");
  process.exit(2);
}

const levels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const models = values.model.map((spec) => {
  const last = spec.slice(spec.lastIndexOf(":") + 1);
  const [ref, thinking] = levels.has(last) ? [spec.slice(0, spec.lastIndexOf(":")), last] : [spec, undefined];
  const slash = ref.indexOf("/");
  return { provider: ref.slice(0, slash), id: ref.slice(slash + 1), thinking, slug: spec.replace(/[^A-Za-z0-9.-]+/g, "_") };
});
const chosen = values.scenarios.split(",").map((s) => s.trim());
const unknown = chosen.filter((name) => !Object.hasOwn(scenarios, name));
if (unknown.length > 0 || new Set(chosen).size !== chosen.length) {
  console.error(`--scenarios takes distinct names from ${Object.keys(scenarios).join(",")}; got ${values.scenarios}`);
  process.exit(2);
}
const compactAt = Number(values["compact-at"]);
const out = resolve(values.out ?? join(".bench", `e2e-${new Date().toISOString().replace(/[:.]/g, "-")}`));
mkdirSync(dirname(out), { recursive: true });
try {
  mkdirSync(out);
} catch (error) {
  console.error(`--out must be a new directory: ${error instanceof Error ? error.message : error}`);
  process.exit(2);
}

const packageDir = stagePackage(join(out, "package"));
const agentDir = join(out, "agent");
const providerNames = [...new Set(models.map((m) => m.provider))];
const isolation = ["--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp"];

function removeCredentials() {
  try {
    returnCredentials(agentDir);
  } catch (error) {
    console.error(`Could not return the refreshed OpenAI login: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  } finally {
    rmSync(join(agentDir, "auth.json"), { force: true });
  }
}
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    if (interrupted) return;
    interrupted = true;
    // Pi saves a refreshed OAuth token even after its caller aborts, so stop every Pi first.
    await Promise.allSettled([...running].map((session) => session.stop()));
    removeCredentials();
    process.exit(130);
  });
}

const results = [];
try {
  await run();
} finally {
  removeCredentials();
}
writeFileSync(join(out, "report.json"), JSON.stringify(results, null, 2));
const expected = models.length * chosen.length;
console.log(`${results.filter((r) => r.passed).length}/${expected} passed; ${out}`);
if (interrupted || results.length !== expected || !results.every((r) => r.passed)) process.exitCode = 1;

async function run() {
  console.log(prepareAgent(agentDir, { packageDir, providerNames }));
  if (providerNames.includes("openai")) {
    // One request refreshes the OAuth token here, so parallel sessions do not each rotate it.
    const openai = models.find((m) => m.provider === "openai");
    execFileSync(process.execPath, [cliPath, "-p", "Reply with OK", "--model", `openai/${openai.id}`, "--no-session", "--no-skills", "--no-context-files"], {
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, stdio: ["ignore", "ignore", "inherit"],
    });
    returnCredentials(agentDir);
  }

  const probe = new PiSession({ agentDir, cwd: out, sessionDir: join(out, "probe"), model: models[0], args: ["--no-session"] });
  let catalog;
  try {
    await probe.start();
    catalog = await probe.client.getAvailableModels();
  } finally {
    await probe.stop();
  }
  const overrides = Object.fromEntries(models.map((m) => {
    const found = catalog.find((c) => c.provider === m.provider && c.id === m.id);
    if (!found) throw new Error(`Model ${m.provider}/${m.id} is not available`);
    return [`${m.provider}/${m.id}`, { reserveTokens: found.contextWindow - compactAt }];
  }));
  updateSettings(agentDir, (s) => ({ ...s, compaction: { enabled: true, modelOverrides: overrides } }));

  const queue = models.flatMap((model) => chosen.map((name) => () => runOne(model, name)));
  const workers = Array.from({ length: Number(values.concurrency) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) results.push(await job());
  });
  await Promise.all(workers);
}

async function runOne(model, name) {
  const dir = join(out, model.slug, `scenario-${name}`);
  // Outside any repository, so the model's git commands see only the scenario's files.
  const cwd = join(tmpdir(), "vcc-hybrid-e2e", basename(out), model.slug, `scenario-${name}`);
  rmSync(cwd, { recursive: true, force: true });
  const sessionDir = join(dir, "sessions");
  mkdirSync(cwd, { recursive: true });
  const result = { model: `${model.provider}/${model.id}`, thinking: model.thinking, scenario: name, cwd, checks: [], notes: {}, started: new Date().toISOString() };
  const open = async ({ args = [] } = {}) => {
    const session = new PiSession({ agentDir, cwd, sessionDir, model, thinking: model.thinking, args: [...isolation, ...args] });
    sessions.push(session);
    await session.start();
    return session;
  };
  const sessions = [];
  let seed = Number(name) * 1000;
  const env = {
    cwd,
    model,
    open,
    check: (check, ok, detail) => result.checks.push({ check, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) }),
    note: (key, value) => { result.notes[key] = value; },
    async pad(session, count) {
      for (let i = 0; i < count; i++) await session.say(fillerPrompt(seed++));
    },
    async fill(session, count) {
      const target = (await session.compactions()).length + count;
      for (let i = 0; i < 30 && (await session.compactions()).length < target; i++) await session.say(fillerPrompt(seed++));
      const reached = (await session.compactions()).length;
      if (reached < target) throw new Error(`filler did not reach ${target} compactions (got ${reached})`);
    },
  };
  try {
    await scenarios[name](env);
  } catch (error) {
    result.error = error instanceof Error ? error.stack : String(error);
  } finally {
    for (const session of sessions) {
      result.extensionNotes = [...(result.extensionNotes ?? []), ...session.notes];
      await session.stop().catch(() => {});
    }
  }
  result.finished = new Date().toISOString();
  result.passed = !result.error && result.checks.every((c) => c.ok);
  const files = readdirSync(sessionDir, { recursive: true }).filter((f) => String(f).endsWith(".jsonl"));
  writeFileSync(join(dir, "transcript.md"), files.map((f) => renderTranscript(join(sessionDir, String(f)))).join("\n\n---\n\n"));
  writeFileSync(join(dir, "result.json"), JSON.stringify(result, null, 2));
  console.log(`${result.passed ? "PASS" : "FAIL"} ${model.slug} scenario ${name}${result.error ? ` (error: ${result.error.split("\n")[0]})` : ""}`);
  for (const c of result.checks.filter((c) => !c.ok)) console.log(`  - ${c.check}${c.detail ? `: ${c.detail}` : ""}`);
  return result;
}
