import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, it } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { CONFIG_DIR_NAME, SessionManager } from "@earendil-works/pi-coding-agent";
import { assistant, jiti, model, usage, user } from "./helpers.mjs";

const { default: hybrid } = await jiti.import("../extension/index.ts");
const { bridgeWriter } = await jiti.import("../extension/bridge/writer.ts");
const { paths, recheck } = await jiti.import("../extension/bridge/records.ts");
const { copyHistory } = await jiti.import("../extension/bridge/history.ts");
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
const toolContext = { messages: [input, answer, ...suffix, instruction] };
const rows = records => records.map(row => JSON.stringify(row) + "\n").join("");

function history() {
  const parent = {
    ccSessionId: randomUUID(), cwd, model: "test", promptDigest: hash('["claude_code",""]'),
    digests: [hash("a"), hash("b")], uuids: [randomUUID(), randomUUID()], cuttable: [true, true], dirtyTail: false,
  };
  const records = [input, answer].map(({ role, content }, i) => ({
    cwd, type: role, message: { role, content }, sessionId: parent.ccSessionId,
    uuid: parent.uuids[i], parentUuid: parent.uuids[i - 1] ?? null,
  }));
  return { parent, records };
}

it("copies only the approved prefix, preserving the suffix, error and empty results and the original", () => {
  const { parent, records } = history();
  const before = structuredClone({ toolContext, parent });
  const owner = randomUUID(), copy = randomUUID();
  const { request, content, mirror } = copyHistory(toolContext, parent, rows([...records, { type: "user", text: "private" }]), copy, owner);
  assert.deepEqual(content.trim().split("\n").map(line => JSON.parse(line).message), records.map(r => r.message));
  assert.equal(content.includes(parent.ccSessionId), false);
  assert.equal(JSON.parse(content.split("\n")[1]).parentUuid, owner);
  assert.equal(mirror.uuids[0], owner);
  assert.equal(mirror.dirtyTail, true);
  assert.deepEqual(request.messages[2].content, [block("Next\n[preceding assistant: #2]\n[#3]")]);
  assert.deepEqual(request.messages.slice(3), toolContext.messages.slice(3));
  mirror.digests.pop();
  assert.deepEqual({ toolContext, parent }, before);
});

it("refuses edits, exclusions, extra records, saved replacements, lossy blocks and repaired tool calls", () => {
  const { parent, records } = history();
  const changed = { ...records[0], message: { role: "user", content: "Task" } };
  const extra = { ...records[0], uuid: randomUUID(), type: "attachment", attachment: { type: "file" } };
  const check = (messages = toolContext.messages, log = records) => assert.throws(() =>
    copyHistory({ messages }, parent, rows(log), randomUUID(), randomUUID()));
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
    const messages = structuredClone(toolContext.messages);
    mutate(messages);
    check(messages);
  }
});

function fixture(t, session = randomUUID()) {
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
  const states = new Map([[session, parent]]);
  const sessions = { states, known: new Set([session]), loaded: new Set([session]), writers: new Map() };
  const selected = model({ id: "test", baseUrl: id, provider: id, api: id });
  const config = { models: [selected], baseUrl: id, apiKey: "not-used", api: id, streamSimple() {} };
  const settings = { packages: ["npm:pi-claude-bridge"] };
  const ctx = { cwd, model: selected, sessionManager: { getSessionId: () => session }, modelRegistry: { getRegisteredProviderConfig: () => config } };
  share("sessionRegistry", sessions);
  share("sessionCwds", new Map([[session, cwd]]));
  share("activeStreamSimple", config.streamSimple);
  const write = bridgeWriter({ getSettings: () => settings }, ctx);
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
  const begin = async (job, kind = "fork") => {
    const seed = states.get(job);
    assert.notEqual(job, session);
    const copy = seed.ccSessionId;
    assert.notEqual(copy, parent.ccSessionId);
    const target = kind === "direct" ? copy : randomUUID();
    if (target !== copy) put(p.log(target), readFileSync(p.log(copy), "utf8").replaceAll(copy, target));
    const args = kind === "fork" ? [`--resume=${copy}`, "--fork-session", `--resume-session-at=${parent.uuids[1]}`, `--session-id=${target}`] : [`--resume=${target}`];
    const child = spawn(binary, ["-e", "process.stdin.resume()", "--", ...args]);
    const closed = once(child, "close");
    await once(child, "spawn");
    const save = () => {
      const current = { ...seed, ccSessionId: target };
      states.set(job, current);
      put(p.pointer(job), { version: 1, ...current });
    };
    const close = async () => { child.stdin.end(); await closed; await tick(); };
    return { copy, target, save, close, child, closed };
  };
  return { config, settings, install, manifest, ctx, sessions, write, p, begin, logs, main, parent };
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
      const job = options.sessionId;
      assert(job && !calls.includes(job));
      calls.push(job);
      const running = await begin(job);
      if (calls.length === 1) {
        await running.close();
        unlinkSync(p.log(running.target));
        return { ...answer, stopReason: "error", errorMessage: "429 rate limit", usage: usage(10, 1) };
      }
      running.save();
      await running.close();
      options.signal.addEventListener("abort", () => done.resolve(), { once: true });
      return assistant("- Task (#1)");
    } catch (error) { done.reject(error); throw error; }
  } });
  handlers.turn_end({ outcome: "completed", message: answer }, ctx);
  await done.promise;
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(sessions.states.size, 1);
  assert.equal(logs().length, 1);
  assert.deepEqual(manager.getBranch(), unchanged);
  main();
});

it("declines project shadowing and contradictory pins before branching replies or tool turns", async t => {
  const { settings, write, p, logs, install, begin } = fixture(t);
  const project = join(cwd, CONFIG_DIR_NAME, "npm", "node_modules", "pi-claude-bridge");
  t.after(() => rmSync(project, { recursive: true, force: true }));
  install("0.13.4");
  for (const source of [context, toolContext]) {
    for (const version of ["0.13.2", "0.13.4"]) {
      settings.packages = [`npm:pi-claude-bridge@${version}`];
      const send = async (request, session) => {
        assert.equal(request, source);
        assert.equal(session, undefined);
        return answer;
      };
      if (version === "0.13.2") await write(source, new AbortController().signal, send);
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, "package.json"), JSON.stringify({ name: "pi-claude-bridge", version }));
      await write(source, new AbortController().signal, send);
      rmSync(project, { recursive: true });
    }
    await write(source, new AbortController().signal, async (_, session) => {
      const running = await begin(session, source === context ? "fork" : "prefix");
      running.save();
      await running.close();
      return answer;
    });
    await tick();
    assert.deepEqual(readdirSync(p.tickets), []);
    assert.equal(logs().length, 1);
  }
});

it("keeps one unchanged sessionless request for unsupported or ambiguous installations and input", async t => {
  const { config, settings, install, manifest, write, p, logs, main } = fixture(t);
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
  install("0.14.0");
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

it("keeps the parent, isolates concurrent attempts and waits for close even with an early save", async t => {
  const { write, begin, p, logs, main, sessions, install } = fixture(t);
  install("1.0.0");
  const start = async kind => {
    let active;
    await write(kind === "prefix" ? toolContext : context, new AbortController().signal, async (request, job) => {
      active = await begin(job, kind);
      active.save();
      return answer;
    });
    return active;
  };
  const pending = await Promise.all(["fork", "prefix", "direct"].map(start));
  recheck(cwd);
  assert.equal(logs().length, 6);
  for (const job of pending.reverse()) await job.close();
  assert.equal(logs().length, 1);
  assert.deepEqual(readdirSync(p.tickets), []);
  for (const map of [sessions.known, sessions.loaded, sessions.states]) assert.equal(map.size, 1);
  main();
});

it("waits for a cancelled child to close before reclaiming the unchanged writer copy", async t => {
  const { write, begin, logs, main, p } = fixture(t);
  for (const kind of ["fork", "prefix"]) {
    const controller = new AbortController();
    let running;
    await write(context, controller.signal, async (_, job) => {
      running = await begin(job, kind);
      controller.abort();
      return { ...answer, stopReason: "aborted" };
    });
    assert.equal(logs().length, 3);
    unlinkSync(p.log(running.target));
    running.child.kill();
    await running.closed;
    await tick();
    assert.equal(logs().length, 1);
    main();
  }
});

it("preserves ambiguous copies after a failed attempt with no saved pointer", async t => {
  const { sessions, write, begin, main, p } = fixture(t);
  for (const condition of ["target remains", "seed replaced", "copy changed"]) {
    let job, running;
    await write(context, new AbortController().signal, async (_, key) => {
      job = key;
      running = await begin(job);
      await running.close();
      if (condition !== "target remains") unlinkSync(p.log(running.target));
      if (condition === "seed replaced") sessions.states.set(job, { ...sessions.states.get(job) });
      if (condition === "copy changed") writeFileSync(p.log(running.copy), "\n", { flag: "a" });
      return { ...answer, stopReason: "error", errorMessage: "429 rate limit" };
    });
    await tick();
    recheck(cwd);
    assert(existsSync(p.log(running.copy)), condition);
    assert.equal(existsSync(p.log(running.target)), condition === "target remains");
    assert(sessions.states.has(job));
    assert(!existsSync(p.closed(job)));
    main();
  }
});

it("leaves unknown and active files alone and rechecks unchanged closed jobs after interruption", async t => {
  const { sessions, write, begin, p, logs, main } = fixture(t);
  let job, active;
  await write(context, new AbortController().signal, async (_, key) => {
    job = key;
    active = await begin(key);
    active.save();
    writeFileSync(`${p.closed(job)}.lock`, "");
    await active.close();
    return answer;
  });
  await tick();
  assert(existsSync(p.closed(job)));
  unlinkSync(`${p.closed(job)}.lock`);
  for (const map of [sessions.known, sessions.loaded, sessions.states]) map.delete(job);
  sessions.states.set("other", { ccSessionId: active.target });
  recheck(cwd);
  assert.equal(logs().length, 3);
  sessions.states.delete("other");
  recheck(cwd);
  assert.equal(logs().length, 1);
  await write(context, new AbortController().signal, async (_, key) => {
    job = key;
    return answer;
  });
  assert(existsSync(p.start(job)));
  recheck(cwd);
  assert.equal(logs().length, 2);
  main();
});
