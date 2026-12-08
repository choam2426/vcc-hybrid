import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendTurns, base, compactInto, jiti, model, registry, session, usage, user, writer } from "./helpers.mjs";

const state = await jiti.import("../extension/state.ts");
const { addState, latestState, resolveWriter, withState, stateIndexPrompt, STATE_HEADING } = state;

const signal = () => new AbortController().signal;
/** The stored record without the write timing, which differs per run. */
const memory = (result) => {
  const { written, ...record } = result.details.hybridMemory;
  return record;
};
const refsOf = (call) => call.input.newlyCompacted.map((m) => m.text);
async function compact(manager, firstKeptEntryId, reg, options = {}) {
  const branch = manager.getBranch();
  const result = await addState(base(firstKeptEntryId), { branchEntries: branch, session: manager, focus: options.focus }, writer(reg, options.writer), options.signal ?? signal(), options.fallback);
  compactInto(manager, result);
  return result;
}

describe("addState", () => {
  it("sends the messages before the boundary and the retained ones after it with their recall numbers, and records the answer", async () => {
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
      newlyCompacted: [
        { ref: 0, role: "user", text: "turn 0 question about subject0" },
        { ref: 1, role: "assistant", text: "turn 0 answer about subject0" },
        { ref: 2, role: "user", text: "turn 1 question about subject1" },
        { ref: 3, role: "assistant", text: "turn 1 answer about subject1" },
      ],
      retained: [
        { ref: 4, role: "user", text: "turn 2 question about subject2" },
        { ref: 5, role: "assistant", text: "turn 2 answer about subject2" },
      ],
    });
    assert.deepEqual(memory(result), { status: "ready", text: "- subject0 — decided (#0)", coveredThrough: ids[3] });
    assert.equal(result.details.compactor, "vcc-hybrid");
    assert.deepEqual(result.usage, usage(100, 10));
  });

  it("records an empty index when the model answers NONE", async () => {
    const { manager, ids } = session(2);
    const result = await compact(manager, ids[2], registry(() => "NONE"));
    assert.deepEqual(memory(result), { status: "empty", coveredThrough: ids[1] });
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
    assert.deepEqual(memory(result), { status: "ready", text: "- second", coveredThrough: later[1] });
  });

  it("keeps the previous index when a request fails, and covers the missed messages next time", async () => {
    const { manager, ids } = session(2);
    await compact(manager, ids[2], registry(() => "- first"));
    const missed = appendTurns(manager, 2, 1);
    const failed = await compact(manager, missed[0], registry(() => ({ role: "assistant", stopReason: "length", content: [], usage: usage(1, 1) })));
    assert.deepEqual(memory(failed), { status: "failed", reason: "model-response", text: "- first", coveredThrough: ids[1] });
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

  it("removes citations to numbers that are not messages, and records the write", async () => {
    const { manager, ids } = session(3);
    const result = await compact(manager, ids[4], registry(() => "- subject0 — decided (#0, #41)\n- subject1 (refs 2~3)"));
    const { written, text } = result.details.hybridMemory;

    assert.equal(text, "- subject0 — decided (#0)\n- subject1 (#2~#3)");
    assert.equal(written.model, "test/writer");
    assert.equal(written.dropped, 1);
    assert.equal(typeof written.ms, "number");
  });

  it("leaves message numbers out of the text it sends", async () => {
    const { manager } = session(1);
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "numbered question" }, { type: "text", text: "[#2]" }], timestamp: 1 });
    const boundary = manager.appendMessage(user("last"));
    const reg = registry(() => "- done");
    await compact(manager, boundary, reg);
    assert.equal(reg.calls[0].input.newlyCompacted[2].text, "numbered question");
  });

  it("sends all compacted and retained text together in one request", async () => {
    const { manager } = session(1);
    const old = "x".repeat(80_000);
    const recent = "y".repeat(60_000);
    const last = manager.appendMessage(user(old));
    const boundary = manager.appendMessage(user(recent));
    const reg = registry(() => "- done");
    const result = await compact(manager, boundary, reg, { writer: { model: model({ contextWindow: 32_768 }) } });
    assert.equal(reg.calls.length, 1);
    assert.equal(reg.calls[0].input.newlyCompacted.at(-1).text, old);
    assert.equal(reg.calls[0].input.retained[0].text, recent);
    assert.equal(result.details.hybridMemory.coveredThrough, last);
  });

  it("includes model-visible retained handoffs and shell output", async () => {
    const { manager } = session(1);
    const boundary = manager.appendCustomMessageEntry("handoff", "resume here", false);
    for (const excludeFromContext of [false, true]) {
      manager.appendMessage({ role: "bashExecution", command: "echo ok", output: excludeFromContext ? "hidden-output" : "visible-output", exitCode: 0, cancelled: false, truncated: false, excludeFromContext, timestamp: 1 });
    }
    const reg = registry(() => "- done");
    await compact(manager, boundary, reg);
    const texts = reg.calls[0].input.retained.map(m => m.text);
    assert.equal(texts.length, 2);
    assert.equal(texts[0], "resume here");
    assert.match(texts[1], /visible-output/);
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
    assert.deepEqual(memory(failed), { status: "failed", reason: "rate-limit", text: "- ok", coveredThrough: ids[1] });
  });

  it("retries the same complete input on the fallback and counts both attempts", async () => {
    const { manager, ids } = session(2);
    const reg = registry((_call, n) => n === 1
      ? { role: "assistant", stopReason: "error", errorMessage: "quota exceeded", content: [], usage: usage(10, 0) }
      : "- recovered");
    const result = await compact(manager, ids[2], reg, { fallback: writer(reg, { model: model({ id: "session" }) }) });
    assert.deepEqual(reg.calls.map(({ model }) => model.id), ["writer", "session"]);
    assert.deepEqual(reg.calls[1].input, reg.calls[0].input);
    assert.equal(result.details.hybridMemory.text, "- recovered");
    assert.equal(result.usage.input, 110);
  });

  it("preserves the previous record if the fallback also reaches its limit", async () => {
    const { manager, ids } = session(2);
    await compact(manager, ids[2], registry(() => "- previous"));
    const keepFrom = appendTurns(manager, 2, 1)[0];
    const reg = registry(() => { throw new Error("insufficient_quota"); });
    const result = await compact(manager, keepFrom, reg, { fallback: writer(reg, { model: model({ id: "session" }) }) });

    assert.deepEqual(reg.calls.map(({ model }) => model.id), ["writer", "session"]);
    assert.deepEqual(memory(result), {
      status: "failed", reason: "quota-exhausted", text: "- previous", coveredThrough: ids[1],
      fallback: { model: "test/session", reason: "quota-exhausted" },
    });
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
    assert.deepEqual(memory(result), { status: "failed", reason: "generation-error" });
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
