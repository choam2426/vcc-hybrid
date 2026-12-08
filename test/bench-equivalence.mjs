import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { createJiti } from "jiti";
import { buildSessionProjection, convertToLlm, DEFAULT_COMPACTION_SETTINGS, getLatestCompactionEntry } from "@earendil-works/pi-coding-agent";
import { withHybridCompaction, withMemoryIndex } from "../bench/hybrid-compaction.mjs";
import { evidenceStateGuidance } from "../bench/pi-baseline.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "keep": { type: "string" },
    "keep-recent-tokens": { type: "string", default: String(DEFAULT_COMPACTION_SETTINGS.keepRecentTokens) },
    "context-window": { type: "string", default: "400000" },
    "match": { type: "string" },
  },
});
if (positionals.length === 0) {
  console.error("Usage: node test/bench-equivalence.mjs [--keep keep:0] [--keep-recent-tokens N] [--context-window N] [--match REGEX] <session dir or file>...");
  process.exit(2);
}

const scratch = mkdtempSync(join(tmpdir(), "vcc-hybrid-equivalence-"));
process.env.PI_VCC_CONFIG_PATH = join(scratch, "pi-vcc.json");
const piDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const { prepareCompaction } = await import(pathToFileURL(join(piDist, "core/compaction/compaction.js")).href);
const jiti = createJiti(import.meta.url);
const { buildGlobalIndexById } = await jiti.import("@sting8k/pi-vcc/src/core/global-indices.ts");
const { registerBeforeCompactHook } = await jiti.import("@sting8k/pi-vcc/src/hooks/before-compact.ts");
const { registerRecallTool: registerStockRecall } = await jiti.import("@sting8k/pi-vcc/src/tools/recall.ts");
const { vccCompact } = await jiti.import("../extension/vcc/compact.ts");
const { parseKeepAndPrompt } = await jiti.import("../extension/vcc/core/compact-args.ts");
const { registerRecallTool } = await jiti.import("../extension/vcc/tools/recall.ts");
const state = await jiti.import("../extension/state.ts");

const STOCK_TOOL = "vcc_recall";
const OUR_TOOL = "vcc_hybrid_recall";
const stockHandlers = {};
registerBeforeCompactHook({ on: (name, handler) => { stockHandlers[name] = handler; } });
const registeredTool = (register) => {
  let tool;
  register({ registerTool: (definition) => { tool = definition; } });
  return tool;
};
const stockRecall = registeredTool(registerStockRecall);
const ourRecall = registeredTool(registerRecallTool);

function benchHandler(summarizeState) {
  const loaded = {
    extensions: [{
      path: "pi-vcc",
      handlers: new Map([["session_before_compact", [stockHandlers.session_before_compact]]]),
      tools: new Map([[STOCK_TOOL, { definition: stockRecall }]]),
    }],
  };
  return withHybridCompaction(loaded, "pi-vcc", summarizeState, evidenceStateGuidance, "[Evidence Index]", undefined, 8000)
    .extensions[0];
}

// The recall note at the end of a summary names the tool. With the longer name,
// wrapLongLines breaks that note at a different point, so the note is compared
// with whitespace collapsed; everything before it must match exactly.
function sameSummary(ours, stored) {
  const o = ours.lastIndexOf(`Use \`${OUR_TOOL}\``);
  const s = stored.lastIndexOf(`Use \`${STOCK_TOOL}\``);
  if (o < 0 || s < 0) return ours === stored;
  const flat = (text) => text.replace(/\s+/g, " ").replace(`\`${STOCK_TOOL}\``, `\`${OUR_TOOL}\``);
  return ours.slice(0, o) === stored.slice(0, s) && flat(ours.slice(o)) === flat(stored.slice(s));
}

const keep = parseKeepAndPrompt(values.keep);
const settings = { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: Number(values["keep-recent-tokens"]) };

function originalSessions(path) {
  if (statSync(path).isFile()) return [path];
  return readdirSync(path, { recursive: true })
    .filter((name) => String(name).endsWith(".jsonl") && !String(name).endsWith("events.jsonl"))
    .map((name) => join(path, String(name)))
    .filter((file) => !values.match || new RegExp(values.match).test(file.replaceAll("\\", "/")))
    .filter((file) => {
      const header = JSON.parse(readFileSync(file, "utf8").split("\n", 1)[0]);
      return header.type === "session" && !header.parentSession;
    })
    .sort();
}

function pathTo(entries, leafId) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch = [];
  for (let id = leafId; id; id = byId.get(id)?.parentId) branch.unshift(byId.get(id));
  return branch;
}

function sessionView(entries, branch, file) {
  return {
    getEntries: () => entries,
    getBranch: () => branch,
    getSessionFile: () => file,
    buildSessionProjection: () => buildSessionProjection(branch),
  };
}

function expectedRetained(entries, branch, firstKeptEntryId) {
  if (!firstKeptEntryId) return [];
  const start = branch.findIndex(({ id }) => id === firstKeptEntryId);
  if (start < 0) throw new Error("Stored retention boundary is not on the replay branch");
  const kept = new Set(branch.slice(start).map(({ id }) => id));
  const refs = buildGlobalIndexById(entries);
  return buildSessionProjection(branch).entries.filter(({ sourceEntry }) => kept.has(sourceEntry.id)).flatMap(({ sourceEntry, messages }) => {
    const ref = refs.get(sourceEntry.id);
    return convertToLlm(messages.filter((m) => m.role !== "compactionSummary")).flatMap(({ role, content }) => {
      if (role === "system") return [];
      const text = typeof content === "string" ? content : content.flatMap((p) => {
        if (p.type === "text") return [p.text];
        if (p.type === "toolCall") return [JSON.stringify({ toolCall: p.name, args: p.arguments })];
        return [];
      }).join("\n");
      return text.trim() ? [{ ...(ref === undefined ? {} : { ref }), role, text }] : [];
    });
  });
}

function fakeWriter(answer, captured) {
  return {
    model: { contextWindow: Number(values["context-window"]), reasoning: false },
    reasoning: undefined,
    retry: {},
    modelRegistry: {
      streamSimple: (_model, context) => {
        captured.push(context);
        const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
        return { result: async () => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: answer }], usage }) };
      },
    },
  };
}

const failures = [];
const counts = { compactions: 0, recalls: 0 };
const check = (where, name, ok, detail = "") => {
  if (!ok) failures.push(`${where}: ${name}${detail ? ` (${detail})` : ""}`);
};

const { name: _o, label: _ol, description: ourDescription, execute: _oe, ...ourRest } = ourRecall;
const { name: _s, label: _sl, description: stockDescription, execute: _se, ...stockRest } = stockRecall;
check("tool", "name", ourRecall.name === OUR_TOOL && stockRecall.name === STOCK_TOOL);
check("tool", "description is bench guidance + pi-vcc description", ourDescription === `${evidenceStateGuidance}\n\n${stockDescription}`);
check("tool", "parameters and prompt snippet equal pi-vcc", JSON.stringify(ourRest) === JSON.stringify(stockRest));

async function checkCompactions(file, entries) {
  // Bench records predate coveredThrough and carry pi-vcc's compactor name. Fill in
  // what the extension stores: its own name, and the last message before the
  // compaction's boundary.
  const storedCompactors = new Map();
  for (const [at, entry] of entries.entries()) {
    const memory = entry.type === "compaction" ? entry.details?.hybridMemory : undefined;
    if (!memory) continue;
    storedCompactors.set(entry, entry.details.compactor);
    entry.details.compactor = "vcc-hybrid";
    const boundary = entry.firstKeptEntryId ? entries.findIndex((e) => e.id === entry.firstKeptEntryId) : at;
    memory.coveredThrough = entries.slice(0, boundary).findLast((e) => e.type === "message")?.id;
  }
  for (const [at, stored] of entries.entries()) {
    if (stored.type !== "compaction") continue;
    const where = `${file}#${at}`;
    const before = entries.slice(0, at);
    const branch = pathTo(before, stored.parentId);
    const preparation = prepareCompaction(branch, settings);
    check(where, "tokensBefore", preparation?.tokensBefore === stored.tokensBefore, `${preparation?.tokensBefore} vs ${stored.tokensBefore}`);
    if (!preparation) continue;
    const event = { type: "session_before_compact", preparation, branchEntries: branch, customInstructions: values.keep, reason: "manual", willRetry: false, signal: new AbortController().signal };
    const view = sessionView(before, branch, undefined);
    counts.compactions++;

    const ours = vccCompact(event, view, keep);
    check(where, "vccCompact ok", ours.ok, ours.ok ? "" : ours.reason);
    if (!ours.ok) continue;
    check(where, "summary equals stored", sameSummary(ours.compaction.summary, stored.summary));
    check(where, "firstKeptEntryId equals stored", ours.compaction.firstKeptEntryId === stored.firstKeptEntryId);
    const { compactor: _c, hybridMemory: _m, ...storedDetails } = stored.details;
    const compactor = storedCompactors.get(stored) ?? stored.details.compactor;
    const { compactor: ourCompactor, ...ourDetails } = ours.compaction.details;
    check(where, "details equal stored", compactor === "pi-vcc" && ourCompactor === "vcc-hybrid" && JSON.stringify(ourDetails) === JSON.stringify(storedDetails));

    const storedMemory = stored.details.hybridMemory;
    if (!storedMemory) continue;
    const answer = storedMemory.status === "ready" ? storedMemory.text : "NONE";
    let benchInput;
    const bench = benchHandler(async (input) => { benchInput = input; return answer; });
    const benchResult = await bench.handlers.get("session_before_compact")[0](event, { sessionManager: view, ui: { notify() {} } });
    check(where, "bench summary equals stored", benchResult.compaction?.summary === stored.summary);

    const contexts = [];
    const withMemory = await state.addState(ours.compaction, { branchEntries: branch, session: view }, fakeWriter(answer, contexts), event.signal);
    check(where, "one state request", contexts.length === 1, String(contexts.length));
    if (contexts.length === 1) {
      const { retained, ...shared } = JSON.parse(contexts[0].messages[0].content);
      check(where, "shared state input equals bench", isDeepStrictEqual(shared, benchInput));
      const expected = expectedRetained(before, branch, stored.firstKeptEntryId);
      check(where, "retained input equals visible text after stored boundary", isDeepStrictEqual(retained, expected.length ? expected : undefined));
    }
    check(where, "state text equals stored", withMemory.details.hybridMemory.text === storedMemory.text);

    const branchWith = [...branch, { ...stored, details: withMemory.details }];
    const messages = [{ role: "compactionSummary", summary: ours.compaction.summary, timestamp: 1 }, { role: "user", content: "next", timestamp: 2 }];
    const benchMessages = withMemoryIndex(messages, getLatestCompactionEntry([...branch, stored]));
    // The bench adapter keeps the v0.1.0 heading; only the heading differs.
    const ourMessages = JSON.stringify(state.withState(messages, branchWith)).replace(JSON.stringify(state.STATE_HEADING).slice(1, -1), "[Evidence Index]");
    check(where, "context equals bench", ourMessages === JSON.stringify(benchMessages));
  }
}

function recallRequests(entries) {
  const userTexts = entries
    .filter((e) => e.type === "message" && e.message.role === "user")
    .map((e) => (typeof e.message.content === "string" ? e.message.content : e.message.content.map((p) => p.text ?? "").join(" ")));
  const words = [0.25, 0.5, 0.75].map((at) => userTexts[Math.floor(userTexts.length * at)] ?? "").map((text) =>
    [...new Set(text.match(/[A-Za-z][A-Za-z0-9_-]{4,}/g) ?? [])].sort((a, b) => b.length - a.length).slice(0, 2).join(" "));
  const queries = [...new Set(words.filter(Boolean)), "error|fail"];
  return [
    ...queries.map((query) => ({ query })),
    { query: queries[0], page: 2 },
    { query: queries[0], scope: "all" },
    { range: [0, 25] },
    { range: [100, 140] },
    { expand: [1, 2, 3] },
    { expand: [50] },
    { mode: "touched" },
  ];
}

async function checkRecall(file, entries) {
  const ourFile = join(scratch, basename(file));
  writeFileSync(ourFile, readFileSync(file, "utf8").replaceAll(`"${STOCK_TOOL}"`, `"${OUR_TOOL}"`));
  const branch = pathTo(entries, entries.at(-1).id);
  const run = async (tool, sessionFile, params) => {
    const prepared = tool.prepareArguments ? tool.prepareArguments(params) : params;
    const result = await tool.execute("call", prepared, undefined, undefined, { sessionManager: sessionView(entries, branch, sessionFile) });
    return result.content[0].text;
  };
  for (const params of recallRequests(entries)) {
    const ours = (await run(ourRecall, ourFile, params)).replaceAll(OUR_TOOL, STOCK_TOOL);
    const stock = await run(stockRecall, file, params);
    check(`${file} recall ${JSON.stringify(params)}`, "result equals pi-vcc", ours === stock);
    counts.recalls++;
  }
  rmSync(ourFile);
}

try {
  for (const file of positionals.flatMap(originalSessions)) {
    const entries = readFileSync(file, "utf8").trim().split("\n").slice(1).map((line) => JSON.parse(line));
    await checkRecall(file, entries);
    await checkCompactions(file, entries);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`checked ${counts.compactions} compactions and ${counts.recalls} recalls, ${failures.length} failures`);
for (const failure of failures.slice(0, 40)) console.log(`  ${failure}`);
process.exit(failures.length === 0 && counts.compactions > 0 ? 0 : 1);
