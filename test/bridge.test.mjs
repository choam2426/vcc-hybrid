import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, it } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { CONFIG_DIR_NAME, SessionManager, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { assistant, jiti, model, usage, user } from "./helpers.mjs";

const { default: hybrid } = await jiti.import("../extension/index.ts");
const { bridgeWriter } = await jiti.import("../extension/bridge/writer.ts");
const { paths, recheck } = await jiti.import("../extension/bridge/records.ts");
const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
const { digest } = await jiti.import("../extension/bridge/digest.ts");
const { checkHistory } = await jiti.import("../extension/bridge/history.ts");
const id = "claude-bridge";
const original = process.cwd();
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "vcc-bridge-project-")));
before(() => process.chdir(cwd));
after(() => {
  process.chdir(original);
  rmSync(cwd, { recursive: true, force: true });
});
const hash = value => createHash("sha256").update(value).digest("hex");
const block = text => ({ type: "text", text });
const answer = { ...assistant("Answer"), provider: id };
const input = { ...user(""), content: [block("Task"), block("[#1]")] };
const instruction = user("Index\n[preceding assistant: #2]");
const context = { messages: [input, answer, instruction] };
const suffix = [
  { ...user(""), content: [block("Next"), block("[preceding assistant: #2]"), block("[#3]")] },
  { ...answer, stopReason: "toolUse", content: ["a", "b"].map(id => ({ type: "toolCall", id, name: "read", arguments: {} })) },
  ...["a", "b"].map((toolCallId, i) => ({ role: "toolResult", toolCallId, toolName: "read", isError: i === 0,
    content: i ? [block("")] : [block("Failed"), block("[#5]")] })),
];
const parallelContext = { messages: [input, answer, ...suffix, instruction] };
const toolContext = { messages: [input, answer, suffix[0],
  { ...suffix[1], content: [suffix[1].content[0]] },
  { ...suffix[2], isError: false, content: [block("Result"), block("[#5]")] }, instruction] };
const rows = records => records.map(row => JSON.stringify(row) + "\n").join("");

function history() {
  const parent = {
    ccSessionId: randomUUID(), cwd, model: "test", promptDigest: hash('["claude_code",""]'),
    digests: [input, answer].map(digest), uuids: [randomUUID(), randomUUID()], cuttable: [true, true], dirtyTail: false,
  };
  const records = [input, answer].map(({ role, content }, i) => ({
    cwd, type: role, message: { role, content }, sessionId: parent.ccSessionId,
    uuid: parent.uuids[i], parentUuid: parent.uuids[i - 1] ?? null,
  }));
  return { parent, records };
}

const prompt = { systemPrompt: "Use the sample", tools: [
  { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } },
] };

function login({ parent, records }, { owner = true, org = true, tools = false, snapshot = false } = {}) {
  const sessionId = parent.ccSessionId;
  const organizationUuid = randomUUID();
  if (org) {
    const uuid = randomUUID();
    records[1].parentUuid = uuid;
    records.splice(1, 0, { type: "attachment", uuid, cwd, sessionId, parentUuid: records[0].uuid,
      attachment: { type: "credential_org", organizationUuid } });
  }
  if (owner) records.unshift({ type: "session-owner", sessionId, accountUuid: randomUUID(), organizationUuid });
  if (snapshot) {
    parent.promptDigest = hash(JSON.stringify(["claude_code", prompt.systemPrompt]));
    const reply = records.pop();
    const systemPrompt = ["preset", prompt.systemPrompt];
    const before = { type: "attachment", uuid: randomUUID(), parentUuid: reply.parentUuid, cwd, sessionId,
      attachment: { type: "prompt_snapshot", systemPrompt } };
    reply.parentUuid = before.uuid;
    const name = "mcp__custom-tools__read";
    const [{ description, parameters }] = prompt.tools;
    const schema = { name, description, input_schema: parameters };
    records.push(before, { ...records[0] }, reply, { type: "atis-latch", sessionId },
      { ...before, uuid: randomUUID(), parentUuid: reply.uuid,
        attachment: { type: "prompt_snapshot", systemPrompt: [...systemPrompt], tools: [{ name, description, schema }] } });
  }
  if (tools) {
    const uuid = randomUUID();
    records.push({ type: "user", uuid, cwd, sessionId, parentUuid: records.at(-1).uuid,
      message: { role: "user", content: suffix[0].content.map(b => b.text).join("\n") } });
    const calls = (tools === "single" ? toolContext : parallelContext).messages[3].content;
    const messageId = randomUUID();
    for (const group of tools === "split" ? calls.map(call => [call]) : [calls]) {
      records.push({ type: "assistant", uuid: randomUUID(), cwd, sessionId, parentUuid: records.at(-1).uuid,
        message: { role: "assistant", id: messageId, content: group.map(b => ({
          type: "tool_use", id: b.id, name: "mcp__custom-tools__read", input: b.arguments,
        })) } });
    }
  }
}

it("checks the actual cut and preserves the approved input without rewriting its recording", () => {
  const h = history();
  login(h, { tools: "single" });
  const before = structuredClone({ toolContext, h });
  const { request, prefixWrite, slot } = checkHistory(toolContext, h.parent, rows(h.records));
  assert.equal(prefixWrite, true);
  assert.equal(slot, toolContext.messages.length - 1);
  assert.deepEqual(request.messages[2].content, [block("Next\n[preceding assistant: #2]\n[#3]")]);
  assert.deepEqual(request.messages.slice(3), toolContext.messages.slice(3));
  assert.deepEqual({ toolContext, h }, before);
});

it("refuses edits, exclusions, extra records, saved replacements, lossy blocks and repaired tool calls", () => {
  const { parent, records } = history();
  login({ parent, records }, { tools: "grouped", owner: false, org: false });
  assert.doesNotThrow(() => checkHistory(parallelContext, parent, rows(records)));
  const changed = { ...records[0], message: { role: "user", content: "Task" } };
  const extra = { ...records[0], uuid: randomUUID(), type: "attachment", attachment: { type: "file" } };
  const check = (messages = parallelContext.messages, log = records) => assert.throws(() =>
    checkHistory({ messages }, parent, rows(log)));
  check(undefined, [changed, records[1]]);
  check(undefined, [records[0], extra, { ...records[1], parentUuid: extra.uuid }]);
  check(undefined, [records[0], { ...records[1], parentUuid: null }]);
  check([user("[Extension report] Task"), answer, instruction]);
  check([answer, instruction]);
  for (const mutate of [
    m => m[2].content.push({ type: "image", data: "abc", mimeType: "image/png" }),
    m => m[4].content.push({ type: "image", data: "abc", mimeType: "image/png" }),
    m => { m[3].content[0].id = m[4].toolCallId = "a:b"; },
    m => { m[3].content[1].id = m[5].toolCallId = "a"; },
    m => { [m[4], m[5]] = [m[5], m[4]]; },
    m => m.splice(4, 1),
  ]) {
    const messages = structuredClone(parallelContext.messages);
    mutate(messages);
    check(messages);
  }
});

function fixture(t, session = randomUUID(), shape) {
  const dir = mkdtempSync(join(tmpdir(), "vcc-bridge-"));
  const symbols = new Map();
  const env = { PI_CODING_AGENT_DIR: join(dir, "pi"), CLAUDE_CONFIG_DIR: join(dir, "claude") };
  const prior = new Map(Object.keys(env).map(k => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of prior) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    for (const [k, v] of symbols) if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
    rmSync(dir, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  const share = (key, value) => {
    const symbol = Symbol.for(`${id}:${key}`);
    symbols.set(symbol, globalThis[symbol]);
    globalThis[symbol] = value;
  };
  const put = (file, data) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  };
  const root = join(env.PI_CODING_AGENT_DIR, "npm", "node_modules");
  const manifest = join(root, "pi-claude-bridge", "package.json");
  const install = version => put(manifest, { name: "pi-claude-bridge", version,
    repository: { url: "git+https://github.com/elidickinson/pi-claude-bridge.git" }, pi: { extensions: ["./src/index.ts"] } });
  install("0.13.3");
  put(join(dirname(manifest), "src", "index.ts"), 'throw Error("must not load")');
  const sdk = join(root, "@anthropic-ai", "claude-agent-sdk");
  put(join(sdk, "index.js"), 'throw Error("must not load")');
  const win = process.platform === "win32";
  const binary = join(`${sdk}-${process.platform}-${process.arch}`, win ? "claude.exe" : "claude");
  mkdirSync(dirname(binary));
  if (win) copyFileSync(process.execPath, binary); else symlinkSync(process.execPath, binary);
  const { parent, records } = history();
  if (shape) login({ parent, records }, shape);
  const states = new Map([[session, parent]]);
  const sessions = { states, known: new Set([session]), loaded: new Set([session]), writers: new Map() };
  const selected = model({ id: "test", baseUrl: id, provider: id, api: id });
  const config = { models: [selected], baseUrl: id, apiKey: "not-used", api: id, streamSimple() {} };
  const settings = { packages: ["npm:pi-claude-bridge"] };
  const ctx = { cwd, model: selected, sessionManager: { getSessionId: () => session }, modelRegistry: { getRegisteredProviderConfig: () => config } };
  share("sessionRegistry", sessions);
  share("sessionCwds", new Map([[session, cwd]]));
  share("activeStreamSimple", config.streamSimple);
  const rawWrite = bridgeWriter({ getSettings: () => settings }, ctx);
  mkdirSync(join(env.CLAUDE_CONFIG_DIR, "projects", realpathSync(cwd).normalize("NFC").replace(/[^a-zA-Z0-9]/g, "-")), { recursive: true });
  const p = paths(cwd);
  put(p.log(parent.ccSessionId), rows(records));
  put(p.pointer(session), { version: 1, ...parent });
  const logs = () => readdirSync(p.project).sort();
  const main = () => {
    assert.equal(states.get(session), parent);
    assert.equal(readFileSync(p.log(parent.ccSessionId), "utf8"), rows(records));
    assert.equal(readFileSync(p.pointer(session), "utf8"), JSON.stringify({ version: 1, ...parent }));
  };
  const write = (source, signal, send) => rawWrite(source, signal, async (request, job, options) => {
    options?.transformHeaders({});
    return send(request, job);
  });
  const begin = async (job, request = context, { direct = false, target = randomUUID(), command } = {}) => {
    const seed = states.get(job);
    assert.notEqual(job, session);
    assert.notEqual(seed, parent);
    assert.equal(seed.ccSessionId, parent.ccSessionId);
    assert.equal(seed.dirtyTail, true);
    assert.notEqual(seed.uuids, parent.uuids);
    const prefix = shape?.tools === "single";
    const boundary = records.findIndex(row => shape?.snapshot
      ? row.attachment?.type === "prompt_snapshot" && row.parentUuid === parent.uuids.at(-1)
      : row.uuid === parent.uuids.at(-1));
    const args = prefix ? [`--resume=${target}`] : [`--resume=${seed.ccSessionId}`, "--fork-session",
      `--resume-session-at=${records[boundary].uuid}`, `--session-id=${target}`];
    const log = records.slice(0, boundary + 1).map(row => ({ ...row, sessionId: target }));
    const append = (role, content) => log.push({ type: role, uuid: randomUUID(), sessionId: target, cwd,
      parentUuid: log.at(-1).uuid, message: { role, content } });
    if (prefix) {
      const [next, call, result] = request.messages.slice(2, -1);
      assert.deepEqual(next.content, [block("Next\n[preceding assistant: #2]\n[#3]")]);
      assert.deepEqual([call, result], toolContext.messages.slice(3, -1));
      append("user", next.content);
      const [read] = call.content;
      append("assistant", [{ type: "tool_use", name: `mcp__custom-tools__${read.name}`, id: read.id, input: read.arguments }]);
      append("user", [{ type: "tool_result", tool_use_id: result.toolCallId, content: result.content.map(b => b.text).join("\n") }]);
    }
    append("user", request.messages.at(-1).content);
    if (prefix) put(p.log(target), rows(log));
    const child = spawn(binary, ["-e", "process.stdin.resume()", "--", ...(command ?? (direct ? [`--resume=${parent.ccSessionId}`] : args))]);
    const closed = once(child, "close");
    await once(child, "spawn");
    if (!prefix) put(p.log(target), rows(log));
    const close = async () => { child.stdin.end(); await closed; await tick(); };
    const record = output => {
      append("assistant", output.content);
      put(p.log(target), rows(log));
      const messages = [...request.messages, output];
      const uuids = log.filter(row => row.message).map(row => row.uuid);
      assert.equal(uuids.length, messages.length);
      assert.equal(new Set(uuids).size, messages.length);
      const current = { cwd, model: seed.model, promptDigest: seed.promptDigest, ccSessionId: target,
        uuids, digests: messages.map(digest), cuttable: messages.map(m => m.stopReason !== "toolUse") };
      states.set(job, { ...current, dirtyTail: false });
      return { version: 1, ...current };
    };
    const saveEarly = () => put(p.pointer(job), record(answer));
    const complete = async (output = answer) => {
      const pointer = record(output);
      const released = Promise.withResolvers();
      sessions.writers.set(target, released.promise);
      assert(!existsSync(p.pointer(job)));
      await close();
      assert(existsSync(p.log(target)));
      put(p.pointer(job), pointer);
      setImmediate(() => {
        sessions.writers.delete(target);
        released.resolve();
      });
      return output;
    };
    return { target, saveEarly, complete, close };
  };
  return { config, settings, install, manifest, ctx, sessions, write, rawWrite, p, begin, logs, main, parent, records, put };
}

it("branches through turn_end, sends only the writer instruction and retries under a fresh id", { timeout: 6000 }, async t => {
  const manager = SessionManager.inMemory(cwd);
  const { ctx, settings, begin, sessions, logs, main, p } = fixture(t, manager.getSessionId());
  manager.appendMessage({ role: "system", content: "", timestamp: 0 });
  manager.appendMessage(user("Task"));
  const handlers = {};
  hybrid({
    on: (type, fn) => { handlers[type] = fn; }, getSettings: () => settings, getActiveTools: () => [],
    registerTool() {}, registerCommand() {}, registerEntryRenderer() {},
  });
  ctx.sessionManager = manager;
  ctx.getContextUsage = () => ({ tokens: 365_000 });
  handlers.before_agent_start({ systemPromptOptions: { selectedTools: [], hiddenTools: [] } });
  const agent = handlers.context_with_system({ messages: manager.buildSessionProjection().messages }, ctx).messages;
  manager.appendMessage(answer);
  const unchanged = structuredClone(manager.getBranch());
  const done = Promise.withResolvers();
  const calls = [];
  ctx.modelRegistry.streamSimple = (selected, request, options) => ({ result: async () => {
    try {
      assert.equal(selected, ctx.model);
      assert(options.disableContinuation);
      assert.deepEqual(request.messages.slice(0, -2), agent);
      assert.match(request.messages.at(-1).content, /\[preceding assistant: #2\]$/);
      options.transformHeaders({});
      const job = options.sessionId;
      assert(job && !calls.includes(job));
      calls.push(job);
      const running = await begin(job, { messages: request.messages.filter(m => m.role !== "system") });
      if (calls.length === 1) {
        await running.close();
        unlinkSync(p.log(running.target));
        return { ...answer, stopReason: "error", errorMessage: "429 rate limit", usage: usage(10, 1) };
      }
      options.signal.addEventListener("abort", () => done.resolve(), { once: true });
      return await running.complete(assistant("- Task (#1)"));
    } catch (error) { done.reject(error); throw error; }
  } });
  handlers.turn_end({ outcome: "completed", message: answer }, ctx);
  await done.promise;
  await tick();
  assert.equal(calls.length, 2);
  assert(sessions.states.has(calls[0]));
  assert(!sessions.states.has(calls[1]));
  assert.equal(logs().length, 1);
  assert.deepEqual(manager.getBranch(), unchanged);
  main();
});

for (const contextWindow of [1_000_000, 272_000]) {
  it(`isolates one Bridge write with Pi's ${contextWindow}-token window and leaves the parent ready`, async t => {
    const { config, ctx, install, write, begin, sessions, logs, main, p } = fixture(t, randomUUID(), { snapshot: true });
    install("0.13.4");
    ctx.model.contextWindow = contextWindow;
    config.models = [{ ...ctx.model, contextWindow: 1_000_000 }];
    const session = ctx.sessionManager.getSessionId();
    const source = { ...context, ...prompt };
    const before = structuredClone(source);
    let sent = 0;
    await write(source, new AbortController().signal, async (request, job) => {
      sent++;
      assert(job);
      assert.deepEqual(request, before);
      assert.equal(ctx.model.contextWindow, contextWindow);
      const active = await begin(job, request);
      return active.complete();
    });
    await tick();
    assert.equal(sent, 1);
    assert.deepEqual(source, before);
    assert.equal(ctx.model.contextWindow, contextWindow);
    assert.equal(config.models[0].contextWindow, 1_000_000);
    assert.equal(logs().length, 1);
    assert.deepEqual(readdirSync(p.tickets), []);
    for (const map of [sessions.known, sessions.loaded, sessions.states]) assert.deepEqual([...map.keys()], [session]);
    assert.equal(sessions.writers.size, 0);
    main();
  });
}

it("falls back once for missing, conflicting or invalid Bridge model windows", async t => {
  const { ctx, config, write, main, p } = fixture(t);
  const registered = { ...ctx.model };
  async function fallback(models, effective = registered.contextWindow) {
    config.models = models;
    ctx.model.contextWindow = effective;
    const calls = [];
    await write(context, new AbortController().signal, async (request, job) => {
      calls.push({ request, job });
      return answer;
    });
    assert.deepEqual(calls, [{ request: context, job: undefined }]);
    assert(!existsSync(p.tickets));
    main();
  }
  await fallback([{ ...registered, id: "other" }]);
  await fallback([registered], registered.contextWindow + 1);
  await fallback([registered, { ...registered }]);
  await fallback([registered, { ...registered, contextWindow: 1_000_000 }]);
  await fallback([registered, { id: registered.id }]);
  for (const contextWindow of [0, -1, 1.5, "1", NaN, Infinity, null, Number.MAX_SAFE_INTEGER + 1]) {
    await fallback([registered], contextWindow);
    await fallback([{ ...registered, contextWindow }], 1);
  }
});

it("keeps one unchanged sessionless request for unsupported or ambiguous installations and input", async t => {
  const { ctx, config, settings, install, manifest, write, p, logs, main } = fixture(t);
  config.models = [{ ...ctx.model, contextWindow: 1_000_000 }];
  let sent = 0;
  const fallback = (source = context) => write(source, new AbortController().signal, (request, job) => {
    assert.equal(request, source);
    assert.equal(job, undefined);
    sent++;
    return Promise.resolve(answer);
  });
  for (const version of ["0.13.2", "0.13.3-beta.1", "garbage"]) { install(version); await fallback(); }
  unlinkSync(manifest);
  await fallback();
  install("0.13.4");
  await fallback({ messages: [user("edited"), answer, instruction] });
  settings.packages.push("npm:another-claude-bridge");
  await fallback();
  settings.packages.pop();
  config.streamSimple = () => {};
  await fallback();
  assert.equal(sent, 7);
  assert.equal(logs().length, 1);
  assert(!existsSync(p.tickets));
  main();
});

it("uses only the two supported originals and refuses a project shadow or a contradictory pin", async t => {
  const { settings, write, install, main } = fixture(t);
  const project = join(cwd, CONFIG_DIR_NAME, "npm", "node_modules", "pi-claude-bridge");
  t.after(() => rmSync(project, { recursive: true, force: true }));
  async function refuse() {
    let sent = 0;
    await write(context, new AbortController().signal, async (request, job) => {
      assert.equal(request, context);
      assert.equal(job, undefined);
      sent++;
      return answer;
    });
    assert.equal(sent, 1);
    main();
  }
  for (const version of ["0.13.2", "0.13.3-beta.1", "0.13.5", "0.14.0", "1.0.0"]) {
    install(version);
    await refuse();
  }
  install("0.13.4");
  settings.packages = ["npm:pi-claude-bridge@0.13.3"];
  await refuse();
  settings.packages = ["npm:pi-claude-bridge@0.13.4"];
  mkdirSync(project, { recursive: true });
  await refuse();
});

it("checks the snapshot after the reply against the previous system and the current tools", () => {
  const h = history();
  login(h, { snapshot: true });
  const source = { ...context, ...prompt };
  const check = records => checkHistory(source, h.parent, rows(records));
  const plan = check(h.records);
  assert.equal(plan.forkAt, h.records.at(-1).uuid);
  assert.equal(plan.slot, 2);
  assert.equal(h.parent.uuids.at(-1), h.records.at(-1).parentUuid);
  const earlier = structuredClone(h.records);
  const first = earlier.find(r => r.attachment?.type === "prompt_snapshot");
  first.attachment.tools = structuredClone(earlier.at(-1).attachment.tools);
  first.attachment.tools[0].schema.defer_loading = true;
  assert.equal(check(earlier).forkAt, plan.forkAt);
  for (const mutate of [
    r => { r.at(-1).attachment.systemPrompt[0] = "other preset"; },
    r => { delete r.at(-1).attachment.tools; },
    r => { r.at(-1).attachment.tools[0].schema.input_schema = {}; },
    r => { r.at(-1).attachment.tools[0].schema.defer_loading = true; },
    r => { r.at(-1).attachment.tools = []; },
    r => { r.at(-1).rendered = "extra"; },
    r => { r.at(-1).attachment.restricted = true; },
    r => { r.at(-2).attachment = { type: "queued_command" }; },
    r => r.push({ ...r.at(-1), uuid: randomUUID(), parentUuid: r.at(-1).uuid }),
    r => r.push({ ...r[0] }),
  ]) {
    const copy = structuredClone(h.records);
    mutate(copy);
    assert.throws(() => check(copy), String(mutate));
  }
});

it("only accepts a third identical owner between the checked snapshot and the current single tool turn", async t => {
  const { write, records, parent, p, put, main } = fixture(t, randomUUID(), { snapshot: true, tools: "single" });
  const source = { ...toolContext, ...prompt };
  const path = p.log(parent.ccSessionId);
  const owner = records[0];
  const tail = records.slice(0, -2);
  const current = records.slice(-2);
  const repeated = [...tail, { ...owner }, ...current];
  const plan = checkHistory(source, parent, rows(repeated));
  assert.equal(plan.forkAt, tail.at(-1).uuid);
  assert.equal(plan.prefixWrite, true);
  for (const log of [
    [...tail.slice(0, -1), owner, tail.at(-1), ...current],
    [...tail, current[0], owner, current[1]],
    [...records, owner],
    [...tail.slice(1), owner, ...current],
    [...tail, owner, owner, ...current],
    [...tail, { ...owner, via: "login" }, ...current],
    [...tail, { ...owner, restricted: ["ldr"] }, ...current],
    [...tail, { ...owner, accountUuid: randomUUID() }, ...current],
  ]) {
    put(path, rows(log));
    const calls = [];
    await write(source, new AbortController().signal, async (request, job) => {
      calls.push({ request, job });
      return answer;
    });
    assert.deepEqual(calls, [{ request: source, job: undefined }]);
    assert.equal(readFileSync(path, "utf8"), rows(log));
    assert(!existsSync(p.tickets));
  }
  put(path, rows(records));
  main();
  const parallel = history();
  login(parallel, { snapshot: true, tools: "grouped" });
  parallel.records.splice(-2, 0, parallel.records[0]);
  assert.throws(() => checkHistory({ ...parallelContext, ...prompt }, parallel.parent, rows(parallel.records)));
});

it("keeps a fork at the logical reply when Bridge should have forked at its snapshot", async t => {
  const { parent, write, begin, p, main } = fixture(t, randomUUID(), { snapshot: true });
  const target = randomUUID();
  const command = [`--resume=${parent.ccSessionId}`, "--fork-session",
    `--resume-session-at=${parent.uuids.at(-1)}`, `--session-id=${target}`];
  let job;
  await write({ ...context, ...prompt }, new AbortController().signal, async (request, key) => {
    job = key;
    assert(job);
    const active = await begin(job, request, { command, target });
    return active.complete();
  });
  await tick();
  recheck(cwd);
  assert(existsSync(p.log(target)));
  assert(existsSync(p.pointer(job)));
  assert(!existsSync(p.closed(job)));
  main();
});

it("sends split parallel calls once without a session, even with a common assistant message id", async t => {
  const { install, write, main, p } = fixture(t, randomUUID(), { tools: "split" });
  for (const version of ["0.13.3", "0.13.4"]) {
    install(version);
    const calls = [];
    await write(parallelContext, new AbortController().signal, async (request, job) => {
      calls.push({ request, job });
      return answer;
    });
    assert.deepEqual(calls, [{ request: parallelContext, job: undefined }]);
    assert(!existsSync(p.tickets));
    main();
  }
});

for (const tools of [false, "single"]) {
  const source = tools ? toolContext : context;
  const mode = tools ? "single tool call in one row" : "reply";
  it(`branches a ${mode} with either or both login records, without copying the parent`, async t => {
    for (const version of ["0.13.3", "0.13.4"]) for (const [owner, org, snapshot = false] of [
      [true, false], [false, true], [true, true], [true, true, true],
    ]) {
      await t.test(`${version} owner=${owner} org=${org} repeated owner with snapshot=${snapshot}`, async t => {
        const { install, write, main, begin, logs, sessions, p } = fixture(t, randomUUID(), { owner, org, tools, snapshot });
        install(version);
        let sent = 0;
        await write(snapshot ? { ...source, ...prompt } : source, new AbortController().signal, async (request, job) => {
          assert.equal(logs().length, 1);
          assert(job);
          sent++;
          main();
          const active = await begin(job, request);
          assert.equal(logs().length, 2);
          if (tools) {
            const log = readFileSync(p.log(active.target), "utf8").trim().split("\n").map(JSON.parse);
            assert.deepEqual(log.slice(-3).map(r => r.message.content), [
              [{ type: "tool_use", name: "mcp__custom-tools__read", id: "a", input: {} }],
              [{ type: "tool_result", tool_use_id: "a", content: "Result\n[#5]" }], instruction.content,
            ]);
          }
          recheck(cwd);
          assert.equal(logs().length, 2);
          return active.complete();
        });
        await tick();
        assert.equal(sent, 1);
        assert.equal(logs().length, 1);
        assert.deepEqual(readdirSync(p.tickets), []);
        for (const map of [sessions.known, sessions.loaded, sessions.states]) assert.equal(map.size, 1);
        main();
      });
    }
  });

  it(`rejects ambiguous login, boundary and suffix changes before sending a ${mode}`, async t => {
    const { write, records, p, put, parent, main } = fixture(t, randomUUID(), { tools });
    const variants = [
      r => { r[0].restricted = ["ldr"]; },
      r => { r[0].sessionId = randomUUID(); },
      r => { r[0].accountUuid = ""; },
      r => { r[2].attachment.organizationUuid = randomUUID(); },
      r => { r[2].attachment.renderedRole = "user"; },
      r => { r[2].rendered = "extra"; },
      r => { r[2].attachment.restricted = true; },
      r => r.unshift({ ...r[0], accountUuid: randomUUID() }),
      r => r.unshift({ ...r[0], via: "different" }),
      r => r.unshift(r[0], r[0]),
      r => r.push(r.shift()),
      r => r.push({ ...r[2], uuid: randomUUID(), parentUuid: r.at(-1).uuid }),
      r => r.push({ ...r[2], uuid: randomUUID(), parentUuid: r.at(-1).uuid, attachment: { type: "date" } }),
      r => r.push({ ...r[2], uuid: randomUUID(), parentUuid: r[1].uuid, attachment: { type: "file" } }),
      r => { r[3].message.content = [block("replacement")]; },
      ...(tools ? [r => r.pop(), r => { r[4].message.content = "unrelated"; },
        r => { r[5].message.content[0].id = "other"; }] : []),
    ];
    for (const mutate of variants) {
      const copy = structuredClone(records);
      mutate(copy);
      const path = p.log(parent.ccSessionId);
      put(path, rows(copy));
      let calls = 0;
      await write(source, new AbortController().signal, async (request, job) => {
        calls++;
        assert.equal(request, source);
        assert.equal(job, undefined, String(mutate));
        return answer;
      });
      assert.equal(calls, 1);
      assert.equal(readFileSync(path, "utf8"), rows(copy));
      assert(!existsSync(p.tickets));
      put(path, rows(records));
      main();
    }
  });
}

it("does not treat an early save as CLI close, including cancellation and concurrent writers", async t => {
  const { write, begin, logs, main } = fixture(t);
  const run = async cancel => {
    const controller = new AbortController();
    let active;
    await write(context, controller.signal, async (request, job) => {
      active = await begin(job, request);
      active.saveEarly();
      if (cancel) controller.abort();
      return cancel ? { ...answer, stopReason: "aborted" } : answer;
    });
    return active;
  };
  const active = await Promise.all([run(true), run(false)]);
  assert.equal(logs().length, 3);
  await active[0].close();
  assert.equal(logs().length, 2);
  await active[1].close();
  assert.equal(logs().length, 1);
  main();
});

it("preserves ambiguous ownership, changes, interruptions, missing pointers and additional children", async t => {
  const { write, sessions, p, begin, main } = fixture(t);
  for (const condition of ["no pointer", "wrong slot", "wrong text", "later user", "foreign state", "two children", "parent resume", "other writer"]) {
    let active, job;
    const controller = new AbortController();
    await write(context, controller.signal, async (request, key) => {
      job = key;
      active = await begin(job, request, { direct: condition === "parent resume" });
      if (condition === "no pointer") controller.abort();
      else active.saveEarly();
      if (condition === "wrong slot") sessions.states.get(job).uuids[2] = randomUUID();
      if (condition === "wrong text") {
        const path = p.log(active.target);
        writeFileSync(path, readFileSync(path, "utf8").replace("Index", "Different"));
      }
      if (condition === "later user") writeFileSync(p.log(active.target), rows([{ type: "user" }]), { flag: "a" });
      if (condition === "foreign state") sessions.states.set("other", { ccSessionId: active.target });
      if (condition === "other writer") sessions.writers.set(active.target, Promise.resolve());
      if (condition === "two children") await once(spawn(process.execPath, ["-e", ""]), "close");
      await active.close();
      return controller.signal.aborted ? { ...answer, stopReason: "aborted" } : answer;
    });
    await tick();
    recheck(cwd);
    assert(existsSync(p.log(active.target)), condition);
    assert(!existsSync(p.closed(job)), condition);
    assert(sessions.states.has(job));
    main();
  }
});

it("only reclaims unchanged proven receipts, never old tickets, replaced files or new references", async t => {
  const { write, begin, p, sessions, main, put } = fixture(t);
  for (const condition of ["legacy", "replacement", "active", "unchanged"]) {
    let active, job;
    await write(context, new AbortController().signal, async (request, key) => {
      job = key;
      active = await begin(job, request);
      put(`${p.closed(job)}.lock`, "");
      return active.complete();
    });
    await tick();
    assert(existsSync(p.closed(job)));
    unlinkSync(`${p.closed(job)}.lock`);
    for (const map of [sessions.known, sessions.loaded, sessions.states]) map.delete(job);
    if (condition === "active") sessions.states.set("other", { ccSessionId: active.target });
    if (condition === "legacy") {
      const receipt = JSON.parse(readFileSync(p.closed(job), "utf8"));
      delete receipt.ticket.version;
      put(p.start(job), receipt.ticket);
      put(p.closed(job), receipt);
    }
    if (condition === "replacement") {
      const path = p.log(active.target);
      const bytes = readFileSync(path, "utf8");
      unlinkSync(path);
      put(path, bytes);
    }
    recheck(cwd);
    assert.equal(existsSync(p.log(active.target)), condition !== "unchanged");
    assert.equal(existsSync(p.pointer(job)), condition !== "unchanged");
    main();
  }
});

for (const tools of [false, "single"]) {
  it(`checks the ${tools ? "tool" : "reply"} recording after Pi prepares auth and dispatches at most once`, async t => {
    const { rawWrite, ctx, config, p, records, parent, put, main } = fixture(t, randomUUID(), { tools });
    const source = tools ? toolContext : context;
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false,
      authPath: join(process.env.PI_CODING_AGENT_DIR, "synthetic.json") });
    t.after(() => runtime.dispose?.());
    const registry = new ModelRegistry(runtime);
    const calls = [];
    const stream = (_model, request, options) => {
      calls.push({ request, job: options.sessionId, headers: options.headers });
      const out = createAssistantMessageEventStream();
      out.end({ ...answer, stopReason: "error", errorMessage: "provider error", usage: usage(9, 3) });
      return out;
    };
    globalThis[Symbol.for("claude-bridge:activeStreamSimple")] = stream;
    registry.registerProvider(id, { ...config, streamSimple: stream });
    ctx.modelRegistry = registry;
    const path = p.log(parent.ccSessionId);
    for (const change of ["none", "file", "dirty", "digest", "abort", "auth error"]) {
      const controller = new AbortController();
      const gate = Promise.withResolvers();
      const entered = Promise.withResolvers();
      let prepared = 0;
      runtime.getAuth = async () => {
        prepared++;
        entered.resolve();
        await gate.promise;
        if (change === "auth error") throw new Error("synthetic auth error");
        return { auth: { apiKey: "not-used", headers: { "X-Test": "synthetic" } } };
      };
      calls.length = 0;
      const pending = rawWrite(source, controller.signal, (request, job, transforms) =>
        registry.streamSimple(ctx.model, request, { sessionId: job, ...transforms, signal: controller.signal }).result());
      await entered.promise;
      assert.equal(calls.length, 0);
      if (change === "file") put(path, rows([...records, { type: "session-owner", restricted: ["ldr"] }]));
      if (change === "dirty") parent.dirtyTail = true;
      if (change === "digest") parent.digests[0] = hash("changed");
      if (change === "abort") controller.abort();
      gate.resolve();
      const response = await pending;
      if (change === "abort" || change === "auth error") {
        assert.equal(calls.length, 0);
        assert.equal(prepared, 1);
        assert.equal(response.stopReason, change === "abort" ? "aborted" : "error");
      } else {
        assert.equal(calls.length, 1);
        assert.equal(!!calls[0].job, change === "none", change);
        assert.equal(prepared, change === "none" ? 1 : 2);
        assert.equal(response.usage.input, 9);
        assert.deepEqual(calls[0].headers, { "X-Test": "synthetic" });
        if (change !== "none") assert.deepEqual(calls[0].request.messages.filter(m => m.role !== "system"), source.messages);
      }
      parent.dirtyTail = false;
      parent.digests[0] = digest(input);
      put(path, rows(records));
      main();
    }
  });
}
