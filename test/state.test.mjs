import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendTurns, assistant, base, compactInto, jiti, model, registry, session, usage, user, writer } from "./helpers.mjs";

const state = await jiti.import("../extension/state.ts");
const { addState, latestState, resolveWriter, withState, stateIndexPrompt, STATE_HEADING } = state;

const signal = () => new AbortController().signal;
const refsOf = (call) => call.input.newlyCompacted.map((m) => m.text);
// A writer context that leaves about `chars` characters for the request input.
const windowFor = (chars) => 16_384 + Math.ceil((stateIndexPrompt.length + chars) * 1.15 / 4);
const loneSurrogate = /[�-�](?![�-�])|(?<![�-�])[�-�]/;

async function compact(manager, firstKeptEntryId, reg, options = {}) {
  const branch = manager.getBranch();
  const result = await addState(base(firstKeptEntryId), { branchEntries: branch, session: manager, focus: options.focus }, writer(reg, options.writer), options.signal ?? signal(), options.fallback);
  compactInto(manager, result);
  return result;
}

describe("addState", () => {
  it("sends every message before the boundary with its recall number, and records the answer", async () => {
    const { manager, ids } = session(3);
    const reg = registry(() => "- subject0 — decided (#0)");
    const result = await compact(manager, ids[4], reg);

    assert.equal(reg.calls.length, 1);
    const [call] = reg.calls;
    assert.equal(call.context.systemPrompt, stateIndexPrompt);
    assert.deepEqual(call.input, {
      index: "",
      indexTokens: 0,
      budgetTokens: 8000,
      currentWork: [
        { ref: 4, role: "user", text: "turn 2 question about subject2" },
        { ref: 5, role: "assistant", text: "turn 2 answer about subject2" },
      ],
      newlyCompacted: [
        { ref: 0, role: "user", text: "turn 0 question about subject0" },
        { ref: 1, role: "assistant", text: "turn 0 answer about subject0" },
        { ref: 2, role: "user", text: "turn 1 question about subject1" },
        { ref: 3, role: "assistant", text: "turn 1 answer about subject1" },
      ],
    });
    assert.deepEqual(result.details.hybridMemory, { status: "ready", text: "- subject0 — decided (#0)", coveredThrough: ids[3] });
    assert.equal(result.details.compactor, "vcc-hybrid");
    assert.deepEqual(result.usage, usage(100, 10));
  });

  it("has no separate current work when the whole conversation is compacted", async () => {
    const { manager, ids } = session(2);
    const reg = registry(() => "- x");
    const result = await compact(manager, "", reg);

    assert.equal("currentWork" in reg.calls[0].input, false);
    assert.deepEqual(reg.calls[0].input.newlyCompacted.map(({ ref }) => ref), [0, 1, 2, 3]);
    assert.equal(result.details.hybridMemory.coveredThrough, ids.at(-1));
  });

  it("prefers the last user message and latest replies within the serialized current work budget", async () => {
    const { manager } = session(1);
    const keepFrom = manager.appendMessage(user("older retained request"));
    manager.appendMessage(assistant("older retained reply"));
    const latestRequest = "current request";
    manager.appendMessage(user(latestRequest));
    const longReply = '😀"\\\n'.repeat(12_000);
    manager.appendMessage(assistant(longReply));
    const reg = registry(() => "- x");
    await compact(manager, keepFrom, reg);

    const [{ input: { currentWork } }] = reg.calls;
    assert.deepEqual(currentWork.map(({ ref }) => ref), [4, 5]);
    assert.deepEqual(currentWork[0], { ref: 4, role: "user", text: latestRequest });
    assert.equal(currentWork[1].excerpt, "start");
    assert.ok(longReply.startsWith(currentWork[1].text) && currentWork[1].text.length < longReply.length);
    assert.ok(!loneSurrogate.test(currentWork[1].text));
    assert.ok(JSON.stringify(currentWork).length + ',"currentWork":'.length <= 24_000);
  });

  it("caps an oversized latest user message without losing the compacted evidence", async () => {
    const { manager, ids } = session(1);
    const longRequest = '😀"\\\n'.repeat(12_000);
    const keepFrom = manager.appendMessage(user(longRequest));
    const reg = registry(() => "- x");
    const result = await compact(manager, keepFrom, reg);

    const [{ input: { currentWork, newlyCompacted } }] = reg.calls;
    assert.equal(currentWork.length, 1);
    assert.equal(currentWork[0].excerpt, "start");
    assert.ok(longRequest.startsWith(currentWork[0].text) && currentWork[0].text.length < longRequest.length);
    assert.ok(!loneSurrogate.test(currentWork[0].text));
    assert.ok(JSON.stringify(currentWork).length + ',"currentWork":'.length <= 24_000);
    assert.deepEqual(newlyCompacted.map(({ ref }) => ref), [0, 1]);
    assert.equal(result.details.hybridMemory.coveredThrough, ids[1]);
  });

  it("takes current work from the active branch after context edits", async () => {
    const { manager, ids } = session(3);
    manager.branch(ids[3]);
    manager.appendMessage(user("alternate request"));
    manager.appendContextEdit(ids[2], { content: "replaced request" });
    manager.appendContextEdit(ids[3], null);
    const reg = registry(() => "- x");
    await compact(manager, ids[2], reg);

    assert.deepEqual(reg.calls[0].input.currentWork, [
      { ref: 2, role: "user", text: "replaced request" },
      { ref: 6, role: "user", text: "alternate request" },
    ]);
  });

  it("records an empty index when the model answers NONE", async () => {
    const { manager, ids } = session(2);
    const result = await compact(manager, ids[2], registry(() => "NONE"));
    assert.deepEqual(result.details.hybridMemory, { status: "empty", coveredThrough: ids[1] });
  });

  it("sends only messages after what the previous index covered, with the previous index", async () => {
    const { manager, ids } = session(2);
    await compact(manager, ids[2], registry(() => "- first"));
    const later = appendTurns(manager, 2, 2);
    const reg = registry(() => "- second");
    const result = await compact(manager, later[2], reg);

    assert.equal(reg.calls[0].input.index, "- first");
    assert.deepEqual(refsOf(reg.calls[0]), [
      "turn 1 question about subject1",
      "turn 1 answer about subject1",
      "turn 2 question about subject2",
      "turn 2 answer about subject2",
    ]);
    assert.deepEqual(result.details.hybridMemory, { status: "ready", text: "- second", coveredThrough: later[1] });
  });

  it("keeps the previous index when a request fails, and covers the missed messages next time", async () => {
    const { manager, ids } = session(2);
    await compact(manager, ids[2], registry(() => "- first"));
    const missed = appendTurns(manager, 2, 1);
    const failed = await compact(manager, missed[0], registry(() => ({ role: "assistant", stopReason: "length", content: [], usage: usage(1, 1) })));
    assert.deepEqual(failed.details.hybridMemory, { status: "failed", reason: "model-response", text: "- first", coveredThrough: ids[1] });
    assert.deepEqual(failed.usage, usage(1, 1));

    const later = appendTurns(manager, 3, 1);
    const reg = registry(() => "- third");
    await compact(manager, later[0], reg);
    assert.equal(reg.calls[0].input.index, "- first");
    assert.deepEqual(refsOf(reg.calls[0]), [
      "turn 1 question about subject1",
      "turn 1 answer about subject1",
      "turn 2 question about subject2",
      "turn 2 answer about subject2",
    ]);
  });

  it("splits messages that do not fit the writer's context and updates the index per part", async () => {
    const { manager, ids } = session(4);
    const big = "x".repeat(4000);
    const bigIds = [manager.appendMessage({ role: "user", content: big, timestamp: 1 }), manager.appendMessage({ role: "user", content: big, timestamp: 1 })];
    const keepFrom = appendTurns(manager, 4, 1)[0];
    const contextWindow = windowFor(6000);
    const reg = registry((_call, n) => `- part ${n}`);
    const result = await compact(manager, keepFrom, reg, { writer: { model: model({ contextWindow }) } });

    assert.equal(reg.calls.length, 2);
    const requestLimit = Math.floor((contextWindow - 16_384) * 4 / 1.15);
    for (const { context, input } of reg.calls) {
      assert.deepEqual(input.currentWork.map(({ text }) => text), ["turn 4 question about subject4", "turn 4 answer about subject4"]);
      assert.ok(context.systemPrompt.length + context.messages[0].content.length <= requestLimit);
    }
    assert.deepEqual(reg.calls.map((call) => call.input.index), ["", "- part 1"]);
    assert.deepEqual(reg.calls.map((call) => call.input.newlyCompacted.length), [ids.length + 1, 1]);
    const sent = reg.calls.flatMap(refsOf);
    assert.deepEqual(sent.slice(-2), [big, big]);
    assert.deepEqual(reg.calls.flatMap((call) => call.input.newlyCompacted.map((m) => m.ref)), [...Array(ids.length + 2).keys()]);
    assert.deepEqual(result.details.hybridMemory, { status: "ready", text: "- part 2", coveredThrough: bigIds[1] });
    assert.equal(result.usage.input, 200);
  });

  it("sends a message longer than the writer's context in its own requests, and covers it only after the last part", async () => {
    const { manager, ids } = session(1);
    const long = Array.from({ length: 3000 }, (_, i) => `line ${i} "quoted"
`).join("") + "END-MARKER";
    const longId = manager.appendMessage({ role: "user", content: long, timestamp: 1 });
    const keepFrom = appendTurns(manager, 1, 1)[0];
    const writerModel = { model: model({ contextWindow: windowFor(10_000) }) };

    const reg = registry((_call, n) => `- part ${n}`);
    const result = await compact(manager, keepFrom, reg, { writer: writerModel });
    assert.deepEqual(reg.calls[0].input.newlyCompacted.map((m) => m.ref), [0, 1]);
    const parts = reg.calls.slice(1).map((call) => call.input.newlyCompacted);
    assert.ok(parts.length > 2, String(parts.length));
    assert.ok(parts.every((sent) => sent.length === 1 && sent[0].ref === 2));
    assert.equal(parts.map((sent) => sent[0].text).join(""), long);
    assert.equal(result.details.hybridMemory.coveredThrough, longId);
  });

  it("keeps the index and covered point of the last whole message when a later part fails", async () => {
    const { manager, ids } = session(1);
    const long = Array.from({ length: 3000 }, (_, i) => `line ${i} "quoted"
`).join("");
    manager.appendMessage({ role: "user", content: long, timestamp: 1 });
    const keepFrom = appendTurns(manager, 1, 1)[0];
    const writerModel = { model: model({ contextWindow: windowFor(10_000) }) };
    const failing = registry((_call, n) => {
      if (n === 1) return "- whole messages";
      if (n === 2) return "- first part";
      throw new Error("boom");
    });
    const failed = await compact(manager, keepFrom, failing, { writer: writerModel });
    assert.equal(failing.calls.length, 3);
    assert.deepEqual(failed.details.hybridMemory, { status: "failed", reason: "provider-error", text: "- whole messages", coveredThrough: ids[1] });

    const later = appendTurns(manager, 2, 1);
    const reg = registry(() => "- done");
    await compact(manager, later[0], reg, { writer: writerModel });
    assert.equal(reg.calls[0].input.index, "- whole messages");
    assert.equal(reg.calls[0].input.newlyCompacted[0].ref, 2);
    assert.ok(long.startsWith(reg.calls[0].input.newlyCompacted[0].text));
  });

  it("cuts parts at code points, and fails as context-limit only when not even one fits", async () => {
    const text = "a😀\"b".repeat(20);
    const statuses = new Set();
    for (let contextWindow = windowFor(-200); contextWindow < windowFor(400); contextWindow++) {
      const { manager } = session(0);
      manager.appendMessage(user(text));
      manager.appendMessage(assistant("ok"));
      const keepFrom = appendTurns(manager, 1, 1)[0];
      const reg = registry(() => "- x");
      const result = await compact(manager, keepFrom, reg, { writer: { model: model({ contextWindow }) } });
      const record = result.details.hybridMemory;
      statuses.add(record.status === "failed" ? record.reason : record.status);
      if (record.status !== "ready") continue;
      const sent = reg.calls.flatMap((call) => call.input.newlyCompacted).filter((m) => m.ref === 0).map((m) => m.text);
      assert.equal(sent.join(""), text);
      assert.ok(sent.every((part) => !loneSurrogate.test(part)), JSON.stringify(sent));
    }
    assert.deepEqual([...statuses].sort(), ["context-limit", "ready"]);
  });

  it("fits a short exchange into a 32K writer in one request", async () => {
    const { manager, ids } = session(2);
    const reg = registry(() => "- x");
    const result = await compact(manager, ids[2], reg, { writer: { model: model({ contextWindow: 32_768 }) } });
    assert.equal(reg.calls.length, 1);
    assert.equal(result.details.hybridMemory.status, "ready");
  });

  it("applies Pi's context edits when it catches up on messages from before a failed record", async () => {
    const { manager, ids } = session(3);
    manager.appendContextEdit(ids[1], null);
    manager.appendContextEdit(ids[3], { content: "edited answer" });
    await compact(manager, ids[4], registry(() => { throw new Error("boom"); }));
    const later = appendTurns(manager, 3, 1);
    const reg = registry(() => "- x");
    await compact(manager, later[0], reg);
    const sent = refsOf(reg.calls[0]);
    assert.ok(!sent.includes("turn 0 answer about subject0"), JSON.stringify(sent));
    assert.ok(sent.includes("edited answer"), JSON.stringify(sent));
    assert.ok(!sent.includes("turn 1 answer about subject1"), JSON.stringify(sent));
  });

  it("stops waiting when aborted, even if the provider ignores the signal", async () => {
    const { manager, ids } = session(2);
    const controller = new AbortController();
    const reg = registry(() => {
      setTimeout(() => controller.abort(new Error("user aborted")), 10);
      return new Promise(() => {});
    });
    await assert.rejects(compact(manager, ids[2], reg, { signal: controller.signal }), /user aborted/);
  });

  it("adds up usage across requests, keeping the optional splits", async () => {
    const { manager } = session(1);
    const big = "x".repeat(4000);
    manager.appendMessage(user(big));
    manager.appendMessage(user(big));
    const keepFrom = appendTurns(manager, 1, 1)[0];
    const detailed = { ...usage(100, 10), reasoning: 4, cacheWrite1h: 2, cost: { ...usage(100, 10).cost, totalFromProvider: true } };
    const reg = registry(() => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "- x" }], usage: detailed }));
    const result = await compact(manager, keepFrom, reg, { writer: { model: model({ contextWindow: windowFor(6000) }) } });
    assert.equal(reg.calls.length, 2);
    assert.equal(result.usage.reasoning, 8);
    assert.equal(result.usage.cacheWrite1h, 4);
    assert.equal(result.usage.cost.totalFromProvider, true);
  });

  it("does not leave a provider's late rejection unhandled after an abort", async () => {
    const { manager, ids } = session(2);
    const controller = new AbortController();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const reg = registry(() => {
        controller.abort(new Error("user aborted"));
        return new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late")), 5));
      });
      await assert.rejects(compact(manager, ids[2], reg, { signal: controller.signal }), /user aborted/);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("records what the parts before a failed part covered", async () => {
    const { manager } = session(1);
    const big = "x".repeat(4000);
    const bigIds = [1, 2, 3].map(() => manager.appendMessage({ role: "user", content: big, timestamp: 1 }));
    const keepFrom = appendTurns(manager, 1, 1)[0];
    const contextWindow = windowFor(6000);
    const reg = registry((_call, n) => {
      if (n === 1) return "- part 1";
      throw new Error("boom");
    });
    const result = await compact(manager, keepFrom, reg, { writer: { model: model({ contextWindow }) } });
    assert.equal(reg.calls.length, 2);
    assert.deepEqual(result.details.hybridMemory, { status: "failed", reason: "provider-error", text: "- part 1", coveredThrough: bigIds[0] });
  });

  it("adds the focus to the request and the prompt", async () => {
    const { manager, ids } = session(2);
    const reg = registry(() => "- x");
    await compact(manager, ids[2], reg, { focus: "deployment work" });
    assert.equal(reg.calls[0].input.focus, "deployment work");
    assert.ok(reg.calls[0].context.systemPrompt.startsWith(`${stateIndexPrompt} `));
    assert.notEqual(reg.calls[0].context.systemPrompt, stateIndexPrompt);
  });

  it("cuts an over-budget answer at a line end", async () => {
    const { manager, ids } = session(2);
    const line = `- ${"y".repeat(98)}`;
    const answer = Array.from({ length: 400 }, () => line).join("\n");
    const result = await compact(manager, ids[2], registry(() => answer));
    const text = result.details.hybridMemory.text;
    assert.ok(text.length <= 32_000);
    assert.ok(text.split("\n").every((l) => l === line));
  });

  it("fails as model-response when the model calls a tool", async () => {
    const { manager, ids } = session(2);
    const result = await compact(manager, ids[2], registry(() => ({ role: "assistant", stopReason: "stop", content: [{ type: "toolCall", id: "1", name: "x", arguments: {} }], usage: usage(1, 1) })));
    assert.equal(result.details.hybridMemory.reason, "model-response");
  });

  it("retries a 429 twice, then gives up as rate-limit", async () => {
    const { manager, ids } = session(2);
    const recovering = registry((_call, n) => (n < 3 ? { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests", content: [], usage: usage(0, 0) } : "- ok"));
    const ok = await compact(manager, ids[2], recovering);
    assert.equal(recovering.calls.length, 3);
    assert.equal(ok.details.hybridMemory.text, "- ok");

    const more = appendTurns(manager, 2, 1);
    const limited = registry(() => { throw new Error("rate limit exceeded"); });
    const failed = await compact(manager, more[0], limited);
    assert.equal(limited.calls.length, 3);
    assert.deepEqual(failed.details.hybridMemory, { status: "failed", reason: "rate-limit", text: "- ok", coveredThrough: ids[1] });
  });

  it("switches immediately on quota exhaustion and fits the pending work to the fallback window", async () => {
    const { manager, ids } = session(1);
    const big = "x".repeat(4000);
    manager.appendMessage(user(big));
    const longId = manager.appendMessage(user(big));
    const keepFrom = appendTurns(manager, 1, 1)[0];
    const primary = model({ id: "primary", contextWindow: windowFor(6000) });
    const next = model({ id: "session", contextWindow: windowFor(2600) });
    const reg = registry(({ model }, call) => {
      if (call === 1) return "- covered";
      if (model === primary) return { role: "assistant", stopReason: "error", errorMessage: "Claude quota exceeded — rate limit", content: [], usage: usage(10, 0) };
      return "- recovered";
    });
    const result = await compact(manager, keepFrom, reg, { writer: { model: primary }, fallback: writer(reg, { model: next }) });

    assert.deepEqual(reg.calls.map(({ model }) => model.id), ["primary", "primary", "session", "session"]);
    assert.deepEqual(reg.calls[0].input.newlyCompacted.map(({ ref }) => ref), [0, 1, 2]);
    const resumed = reg.calls.slice(2);
    assert.equal(resumed[0].input.index, "- covered");
    assert.equal(resumed.flatMap(refsOf).join(""), big);
    assert.ok(resumed.every(({ input }) => input.newlyCompacted[0].ref === ids.length + 1));
    assert.deepEqual(result.details.hybridMemory, { status: "ready", text: "- recovered", coveredThrough: longId, fallback: { model: "test/session", reason: "quota-exhausted" } });
    assert.equal(result.usage.input, 310);
  });

  it("preserves the previous record if the fallback also reaches its limit", async () => {
    const { manager, ids } = session(2);
    await compact(manager, ids[2], registry(() => "- previous"));
    const keepFrom = appendTurns(manager, 2, 1)[0];
    const reg = registry(() => { throw new Error("insufficient_quota"); });
    const result = await compact(manager, keepFrom, reg, { fallback: writer(reg, { model: model({ id: "session" }) }) });

    assert.deepEqual(reg.calls.map(({ model }) => model.id), ["writer", "session"]);
    assert.deepEqual(result.details.hybridMemory, {
      status: "failed", reason: "quota-exhausted", text: "- previous", coveredThrough: ids[1],
      fallback: { model: "test/session", reason: "quota-exhausted" },
    });
  });

  it("switches if the configured model cannot fit even one piece", async () => {
    const { manager, ids } = session(2);
    const reg = registry(() => "- recovered");
    const result = await compact(manager, ids[2], reg, {
      writer: { model: model({ contextWindow: 16_384 }) },
      fallback: writer(reg, { model: model({ id: "session" }) }),
    });

    assert.deepEqual(reg.calls.map(({ model }) => model.id), ["session"]);
    assert.deepEqual(result.details.hybridMemory.fallback, { model: "test/session", reason: "context-limit" });
  });

  it("switches when the configured model's deadline expires even if the provider ignores it", async (t) => {
    const { manager, ids } = session(2);
    const deadline = new AbortController();
    t.mock.method(AbortSignal, "timeout", () => deadline.signal, { times: 1 });
    const reg = registry(({ model }) => {
      if (model.id === "session") return "- recovered";
      deadline.abort(new DOMException("Request deadline expired", "TimeoutError"));
      return new Promise(() => {});
    });
    const result = await compact(manager, ids[2], reg, { fallback: writer(reg, { model: model({ id: "session" }) }) });

    assert.deepEqual(reg.calls.map(({ model }) => model.id), ["writer", "session"]);
    assert.deepEqual(result.details.hybridMemory.fallback, { model: "test/session", reason: "timeout" });
  });

  it("does not switch after an internal error before a writer request", async () => {
    const { manager } = session(2);
    const reg = registry(() => "- unexpected");
    const result = await compact(manager, "unknown-boundary", reg, { fallback: writer(reg, { model: model({ id: "session" }) }) });

    assert.equal(reg.calls.length, 0);
    assert.deepEqual(result.details.hybridMemory, { status: "failed", reason: "generation-error" });
  });

  it("throws on user cancellation without invoking the fallback", async () => {
    const { manager, ids } = session(2);
    const controller = new AbortController();
    const reg = registry(() => {
      controller.abort(new Error("user aborted"));
      throw new Error("network failure");
    });
    await assert.rejects(compact(manager, ids[2], reg, {
      signal: controller.signal,
      fallback: writer(reg, { model: model({ id: "session" }) }),
    }), /user aborted/);
    assert.deepEqual(reg.calls.map(({ model }) => model.id), ["writer"]);
  });
});

describe("withState", () => {
  const messages = [
    { role: "compactionSummary", summary: "s", timestamp: 5 },
    { role: "user", content: "next", timestamp: 6 },
  ];

  it("puts the latest index right after the compaction summary", async () => {
    const { manager, ids } = session(2);
    await compact(manager, ids[2], registry(() => "- latest"));
    const out = withState(messages, manager.getBranch());
    assert.equal(out.length, 3);
    assert.deepEqual(out[1], { role: "custom", customType: "vcc-hybrid-memory-index", display: false, content: `${STATE_HEADING}\n- latest`, timestamp: 5 });
    assert.equal(latestState(manager.getBranch()).text, "- latest");
  });

  it("ignores state records written by something other than vcc-hybrid", () => {
    const { manager, ids } = session(2);
    manager.appendCompaction("s", ids[2], 1, { compactor: "other", hybridMemory: { status: "ready", text: "- foreign", coveredThrough: ids[1] } }, true);
    assert.equal(latestState(manager.getBranch()), undefined);
  });

  it("leaves the context alone without an index", () => {
    const { manager } = session(1);
    assert.equal(withState(messages, manager.getBranch()), messages);
  });
});

describe("resolveWriter", () => {
  const sessionModel = model({ id: "session" });
  const other = model({ id: "mini", reasoning: false });
  const ctx = (overrides = {}) => ({ model: sessionModel, thinkingLevel: "high", modelRegistry: registry(() => "", { models: [sessionModel, other] }), ...overrides });

  it("uses the session model and thinking level by default", () => {
    const r = resolveWriter({}, ctx(), {});
    assert.equal(r.ok && r.source, "session");
    assert.equal(r.writer.model, sessionModel);
    assert.equal(r.writer.reasoning, "high");
  });

  it("uses the configured model, without reasoning on a model that has none", () => {
    const r = resolveWriter({ model: "test/mini", thinking: "low" }, ctx(), {});
    assert.equal(r.ok && r.source, "setting");
    assert.equal(r.writer.model, other);
    assert.equal(r.writer.reasoning, undefined);
    assert.equal(r.fallback.model, sessionModel);
    assert.equal(r.fallback.reasoning, "high");
  });

  it("does not fall back to the same model, even when selected with a different effort", () => {
    const r = resolveWriter({ model: "test/session", thinking: "low" }, ctx({ model: { ...sessionModel } }), {});
    assert.equal(r.writer.reasoning, "low");
    assert.equal(r.fallback, undefined);
  });

  it("turns reasoning off when thinking is off", () => {
    assert.equal(resolveWriter({ thinking: "off" }, ctx(), {}).writer.reasoning, undefined);
  });

  it("reports why a writer cannot be chosen", () => {
    assert.deepEqual(resolveWriter({}, ctx({ model: undefined }), {}), { ok: false, problem: "no-session-model" });
    assert.deepEqual(resolveWriter({ model: "mini" }, ctx(), {}), { ok: false, problem: "invalid-model", setting: '"mini"' });
    assert.deepEqual(resolveWriter({ model: 42 }, ctx(), {}), { ok: false, problem: "invalid-model", setting: "42" });
    assert.deepEqual(resolveWriter({ model: { apiKey: "SECRET" } }, ctx(), {}), { ok: false, problem: "invalid-model", setting: "an object" });
    assert.deepEqual(resolveWriter({ thinking: "medum" }, ctx(), {}), { ok: false, problem: "invalid-thinking", setting: '"medum"' });
    assert.deepEqual(resolveWriter("test/mini", ctx(), {}), { ok: false, problem: "invalid-settings", setting: '"test/mini"' });
    assert.deepEqual(resolveWriter({ model: "test/none" }, ctx(), {}), { ok: false, problem: "unknown-model", setting: '"test/none"' });
    const noAuth = ctx({ modelRegistry: registry(() => "", { models: [other], auth: () => false }) });
    assert.deepEqual(resolveWriter({ model: "test/mini" }, noAuth, {}), { ok: false, problem: "no-auth", setting: '"test/mini"' });
  });
});
