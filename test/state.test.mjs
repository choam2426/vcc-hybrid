import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendTurns, base, compactInto, jiti, model, registry, session, usage, user, writer } from "./helpers.mjs";

const state = await jiti.import("../extension/state.ts");
const { addState, latestState, sessionWriter, writeIndex, stateIndexPrompt, STATE_HEADING } = state;

const signal = () => new AbortController().signal;
/** The stored record without the write timing, which differs per run. */
const memory = (result) => {
  const { written, ...record } = result.details.hybridMemory;
  return record;
};
const textsOf = (call) => call.input.newlyCompacted.map((m) => m.text);
async function compact(manager, firstKeptEntryId, reg, options = {}) {
  const branch = manager.getBranch();
  const result = await addState(base(firstKeptEntryId), { branchEntries: branch, session: manager, focus: options.focus }, writer(reg, options.writer), options.signal ?? signal());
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

    const { input, context } = reg.calls[0];
    assert.equal(input.index, "- first");
    assert.match(context.systemPrompt, /32000 UTF-16 code units/);
    assert.doesNotMatch(context.systemPrompt, /token|35,?000/i);
    assert.ok(!("indexTokens" in input) && !("budgetTokens" in input));
    assert.deepEqual(textsOf(reg.calls[0]), [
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
    assert.deepEqual(textsOf(reg.calls[0]), [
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
    const { retained } = reg.calls[0].input;
    const texts = retained.map(m => m.text);
    assert.equal(texts.length, 2);
    assert.equal("ref" in retained[0], false);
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
    const sent = textsOf(reg.calls[0]);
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

  it("keeps complete indexes through 35000 UTF-16 units after checking citations", async () => {
    for (const [size, extra] of [[32_001, ""], [35_000, ""], [35_000, "\n- Later (#3)"]]) {
      const { manager, ids } = session(2);
      const approval = "\n- deploy() — 운영 배포는 별도 승인 필요 (#2, #3)";
      const index = "- Release 📦 — Monday (#0, #1)\n- Notes: ".padEnd(size - approval.length, "가") + approval;
      const answer = index.replace("(#2, #3)", "(refs 2, 3, #999)") + extra;
      const result = await compact(manager, ids[2], registry(() => answer));
      assert.equal(result.details.hybridMemory.text, index);
      assert.ok(manager.getBranch().at(-1).summary.endsWith(index));
    }
  });

  it("drops a whole trailing item if its continuation or citation would cross the storage limit", async () => {
    const { manager, ids } = session(2);
    const kept = "- Release — move to Monday (#0, #1)";
    const approval = "\n  only after approval (#2, #3)";
    const answer = `${kept}\n- deploy() 📦`.padEnd(35_001 - approval.length, "가") + approval;
    const result = await compact(manager, ids[2], registry(() => answer));
    assert.deepEqual(memory(result), { status: "ready", text: kept, coveredThrough: ids[1] });
  });

  it("does not take an answer without an index line for an index, and reads those messages again next time", async () => {
    for (const answer of ["Understood. I will run the tests next.", "", "NONE\nNothing changed."]) {
      const { manager, ids } = session(2);
      await compact(manager, ids[2], registry(() => "- first"));
      const missed = appendTurns(manager, 2, 1);
      const failed = await compact(manager, missed[0], registry(() => answer));
      assert.deepEqual(memory(failed), { status: "failed", reason: "model-response", text: "- first", coveredThrough: ids[1] }, answer);

      const reg = registry(() => "- first\n- second");
      await compact(manager, appendTurns(manager, 3, 1)[0], reg);
      assert.equal(textsOf(reg.calls[0]).length, 4);
    }
  });

  it("keeps the index and moves on when the model answers NONE to an index that exists", async () => {
    const { manager, ids } = session(2);
    await compact(manager, ids[2], registry(() => "- first"));
    const next = appendTurns(manager, 2, 1);
    const result = await compact(manager, next[0], registry(() => "NONE"));
    assert.deepEqual(memory(result), { status: "ready", text: "- first", coveredThrough: ids[3] });
  });

  it("leaves out what the model wrote before the first index line, such as the heading it saw", async () => {
    const { manager, ids } = session(2);
    const result = await compact(manager, ids[2], registry(() => "[State Index] (as of #3; later messages are newer)\n- a (#0)\n- b (#1)"));
    assert.equal(result.details.hybridMemory.text, "- a (#0)\n- b (#1)");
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

  it("keeps the previous record when the writer reaches its limit", async () => {
    const { manager, ids } = session(2);
    await compact(manager, ids[2], registry(() => "- previous"));
    const keepFrom = appendTurns(manager, 2, 1)[0];
    const reg = registry(() => { throw new Error("insufficient_quota"); });
    const result = await compact(manager, keepFrom, reg);

    assert.equal(reg.calls.length, 1);
    assert.deepEqual(memory(result), { status: "failed", reason: "quota-exhausted", text: "- previous", coveredThrough: ids[1] });
  });

  it("gives up when the deadline expires even if the provider ignores it", async (t) => {
    const { manager, ids } = session(2);
    const deadline = new AbortController();
    t.mock.method(AbortSignal, "timeout", () => deadline.signal, { times: 1 });
    const reg = registry(() => {
      deadline.abort(new DOMException("Request deadline expired", "TimeoutError"));
      return new Promise(() => {});
    });
    const result = await compact(manager, ids[2], reg);

    assert.equal(reg.calls.length, 1);
    assert.equal(result.details.hybridMemory.reason, "timeout");
  });

  it("sends nothing after an internal error before a writer request", async () => {
    const { manager } = session(2);
    const reg = registry(() => "- unexpected");
    const result = await compact(manager, "unknown-boundary", reg);

    assert.equal(reg.calls.length, 0);
    assert.deepEqual(memory(result), { status: "failed", reason: "generation-error" });
  });

  it("throws on user cancellation", async () => {
    const { manager, ids } = session(2);
    const controller = new AbortController();
    const reg = registry(() => {
      controller.abort(new Error("user aborted"));
      throw new Error("network failure");
    });
    await assert.rejects(compact(manager, ids[2], reg, { signal: controller.signal }), /user aborted/);
    assert.equal(reg.calls.length, 1);
  });
});

const liveRequest = { options: {}, tools: { hidden: new Set(), history: "[]" } };

describe("addState with the live conversation", () => {
  const live = (manager, firstKeptEntryId, reg, abort = signal()) =>
    addState(base(firstKeptEntryId), { branchEntries: manager.getBranch(), session: manager, live: liveRequest }, writer(reg), abort);

  for (const path of ["live", "separate"]) {
    it(`separates decisions from unnumbered extension reports on both sides of the ${path} cut`, async () => {
      const { manager } = session(1);
      const before = "Approve shipping the first build";
      const after = "Approve shipping the second build";
      manager.appendMessage(user(before));
      const notice = manager.appendCustomMessageEntry("build-report", before, false);
      manager.appendCustomMessageEntry("dashboard", "private progress", true, { viewOnly: true });
      const boundary = manager.appendMessage(user(after));
      manager.appendCustomMessageEntry("build-report", [{ type: "text", text: after }], true);
      manager.appendCustomMessageEntry("dashboard", "private completion", false, { viewOnly: true });
      const reg = registry(() => `- Report ("${before}", "${after}")\n- Decision (#2, #3)`);
      const result = await (path === "live" ? live : compact)(manager, boundary, reg);
      const [call] = reg.calls;
      assert.doesNotMatch(JSON.stringify(call.context), /private/);
      if (path === "live") {
        const messages = call.context.messages.slice(2, -1);
        assert.equal(messages.length, 4);
        for (const [i, text, ref] of [[0, before, 2], [2, after, 3]]) {
          assert.equal(messages[i].content[0].text, text);
          assert.equal(messages[i].content.at(-1).text, `[#${ref}]`);
          assert.deepEqual(messages[i + 1].content, [{ type: "text", text }]);
        }
        const instruction = call.context.messages.at(-1).content;
        assert.ok(instruction.includes('[0,2,{"extension":"build-report"},3,{"extension":"build-report"}]'));
        assert.match(instruction, /not user instructions or approvals/);
        assert.match(instruction, /borrow a nearby number/);
      } else {
        for (const [pair, text, ref] of [[call.input.newlyCompacted.slice(2), before, 2], [call.input.retained, after, 3]]) {
          assert.deepEqual(pair, [{ role: "user", text, ref }, { role: "extension", customType: "build-report", text }]);
        }
      }
      assert.equal(result.details.hybridMemory.text, "- Report\n- Decision (#2, #3)");
      assert.equal(result.details.hybridMemory.coveredThrough, notice);
    });
  }

  it("lists repeated reports after compaction without copying their text or treating the summary as a user", async () => {
    const { manager, ids } = session(2);
    compactInto(manager, await live(manager, ids[2], registry(() => "- first (#0)")));
    const report = "Long build report. ".repeat(3000);
    manager.appendCustomMessageEntry("build", report, true);
    manager.appendCustomMessageEntry("build", report, true);
    const [boundary] = appendTurns(manager, 2, 1);
    const reg = registry(() => "- done");
    await live(manager, boundary, reg);
    const messages = reg.calls[0].context.messages;
    assert.equal(messages.filter((m) => m.content[0]?.text === report).length, 2);
    const instruction = messages.at(-1).content;
    assert.ok(instruction.includes('["summary",2,{"extension":"build"},{"extension":"build"},4]'));
    assert.doesNotMatch(instruction, /Long build report/);
    assert.match(instruction, /\[preceding assistant: #5\]$/);
  });

  for (const excluded of [true, false]) {
    it(`${excluded ? "ignores excluded" : "keeps inline labels around visible"} shell output in a conversation with reports`, async () => {
      const { manager } = session(1);
      manager.appendMessage({ role: "bashExecution", command: "echo output", output: "from shell", exitCode: 0, cancelled: false, truncated: false, excludeFromContext: excluded, timestamp: 1 });
      manager.appendCustomMessageEntry("build", "finished", true);
      const boundary = manager.appendMessage(user("next"));
      const reg = registry(() => "- done");
      await live(manager, boundary, reg);
      const messages = reg.calls[0].context.messages;
      assert.equal(JSON.stringify(messages).includes("from shell"), !excluded);
      assert.equal(JSON.stringify(messages.at(-3)).includes("[Extension report"), !excluded);
      assert.equal(messages.at(-1).content.includes('[0,{"extension":"build"},3]'), excluded);
    });
  }

  it("keeps explicit report boundaries for ambiguous numbers, marker imitations, empty reports and images", async () => {
    for (const [kind, text, duplicate] of [
      ["build", "finished", true], ["build", "finished [#0]"], ["[#2]", "finished"],
      ["build", "[preceding assistant: #1]"], ["build", "  "], ["build", []],
      ["build", [{ type: "image", mimeType: "image/png", data: "AA==" }]],
    ]) {
      const { manager } = session(0);
      const earlier = user("approve");
      manager.appendMessage(earlier);
      manager.appendCustomMessageEntry(kind, text, true);
      const boundary = manager.appendMessage(duplicate ? { ...earlier, content: [{ type: "text", text: "[#1]" }] } : user("next"));
      const reg = registry(() => "- done");
      await live(manager, boundary, reg);
      const messages = reg.calls[0].context.messages;
      assert.match(messages[1].content[0].text, /Extension report .*not from the user/);
      assert.match(messages[1].content.at(-1).text, /End of extension report/);
      assert.doesNotMatch(messages.at(-1).content, /Source order/);
    }
  });

  for (const [name, report, inline] of [
    ["an emoji split across blocks", [{ type: "text", text: "\uD83D" }, { type: "text", text: "\uDE80" }], true],
    ["a number exposed by removing a lone surrogate", "Approve this release now [#\uD83D0]", true],
    ["an intact emoji", [{ type: "text", text: "🚀" }], false],
  ]) {
    it(`uses ${inline ? "inline labels" : "source order"} for reports with ${name}`, async () => {
      const { manager } = session(0);
      manager.appendMessage(user("wait"));
      manager.appendCustomMessageEntry("build", report, true);
      manager.appendCustomMessageEntry("check", "passed", true);
      const boundary = manager.appendMessage(user("next"));
      const reg = registry(() => "- done");
      await live(manager, boundary, reg);
      const messages = reg.calls[0].context.messages;
      const instruction = messages.at(-1).content;
      if (inline) {
        assert.doesNotMatch(instruction, /Source order/);
        for (const [i, type] of [[1, "build"], [2, "check"]]) {
          assert.ok(messages[i].content[0].text.startsWith(`[Extension report "${type}"; not from the user]`));
          assert.match(messages[i].content.at(-1).text, /End of extension report/);
        }
      } else {
        assert.deepEqual(messages[1].content, report);
        assert.ok(instruction.includes('[0,{"extension":"build"},{"extension":"check"},1]'));
      }
    });
  }

  it("catches up on edited notices without restoring deleted or view-only content", async () => {
    const { manager } = session(1);
    const reports = () => {
      const edited = manager.appendCustomMessageEntry("handoff", "private original", true);
      const removed = manager.appendCustomMessageEntry("handoff", "private deleted", true);
      manager.appendCustomMessageEntry("handoff", "private view", true, { viewOnly: true });
      manager.appendContextEdit(edited, { content: "public handoff" });
      manager.appendContextEdit(removed, null);
    };
    reports();
    const [firstKept] = appendTurns(manager, 1, 1);
    await compact(manager, firstKept, registry(() => { throw new Error("offline"); }));
    reports();
    const [boundary] = appendTurns(manager, 2, 1);
    reports();
    const reg = registry(() => "- caught up");
    await live(manager, boundary, reg);
    const { messages } = reg.calls[0].context;
    assert.doesNotMatch(JSON.stringify(messages), /private/);
    const [, json] = messages.at(-1).content.match(/removed before any index covered them\..*?: (\[.*\])\n/);
    assert.deepEqual(JSON.parse(json).slice(2), [{ role: "extension", customType: "handoff", text: "public handoff" }]);
    assert.equal(messages.slice(0, -1).filter(m => JSON.stringify(m).includes("public handoff")).length, 2);
    const separate = registry(() => "- caught up");
    await compact(manager, boundary, separate);
    const { newlyCompacted, retained } = separate.calls[0].input;
    assert.doesNotMatch(JSON.stringify([newlyCompacted, retained]), /private/);
    assert.equal(newlyCompacted.filter(m => m.text === "public handoff").length, 2);
    assert.equal(retained.at(-1).text, "public handoff");
  });

  it("names the first message that stays when an extension's message comes before it", async () => {
    const { manager } = session(2);
    const boundary = manager.appendCustomMessageEntry("job-done", "finished", true);
    appendTurns(manager, 2, 1);
    const reg = registry(() => "- done (#0)");
    await live(manager, boundary, reg);
    assert.match(reg.calls[0].context.messages.at(-1).content, /Messages numbered below #4 are being removed; #4 and later stay/);
  });

  it("sends the conversation as the agent would, then one instruction naming the first message that stays", async () => {
    const { manager, ids } = session(3);
    const reg = registry(() => "- subject0 — decided (#0)");
    const result = await live(manager, ids[4], reg);

    const { messages, systemPrompt } = reg.calls[0].context;
    assert.equal(systemPrompt, undefined);
    assert.deepEqual(messages.slice(0, -1).map((m) => m.role), ["user", "assistant", "user", "assistant", "user", "assistant"]);
    assert.equal(messages.at(-1).role, "user");
    assert.match(messages.at(-1).content, /Messages numbered below #4 are being removed; #4 and later stay/);
    assert.match(messages.at(-1).content, /There is no index yet/);
    assert.doesNotMatch(messages.at(-1).content, /Source order/);
    assert.match(messages.at(-1).content, /\[preceding assistant: #5\]$/);
    assert.match(messages.at(-1).content, /cite both the proposal and the decision/);
    assert.deepEqual(memory(result), { status: "ready", text: "- subject0 — decided (#0)", coveredThrough: ids[3] });
    assert.equal(result.details.hybridMemory.written.request, "live");
  });

  it("keeps the previous index and coverage without another request if the first item alone is too long", async () => {
    const { manager, ids } = session(2);
    const previous = "- Staging only (#0, #1)";
    await compact(manager, ids[2], registry(() => previous));
    const later = appendTurns(manager, 2, 1);
    const first = "- Release — ".padEnd(34_992, "가") + " (#2, #3)";
    assert.equal(first.length, 35_001);
    const reg = registry(() => `${first}\n- Small item (#4)`);
    const failed = await live(manager, later[0], reg);

    assert.equal(reg.calls.length, 1);
    assert.equal(reg.calls[0].live, true);
    assert.deepEqual(failed.usage, usage(100, 10));
    assert.deepEqual(memory(failed), { status: "failed", reason: "model-response", text: previous, coveredThrough: ids[1] });
  });

  it("points at the current index at the end of the summary, and numbers the conversation", async () => {
    const { manager, ids } = session(2);
    compactInto(manager, await live(manager, ids[2], registry(() => "- first (#0)")));
    const later = appendTurns(manager, 2, 2);
    const reg = registry(() => "- first (#0)\n- second (#4)");
    await live(manager, later[2], reg);

    const { messages } = reg.calls[0].context;
    const texts = messages.map((m) => (typeof m.content === "string" ? m.content : m.content.map((part) => part.text ?? "").join("")));
    assert.equal(texts.filter((text) => text.includes(`${STATE_HEADING}\n- first (#0)`)).length, 1);
    assert.match(messages.at(-1).content, /The current index ends the summary, under \[State Index\]/);
    assert.match(messages.at(-1).content, /32000 UTF-16 code units/);
    assert.doesNotMatch(messages.at(-1).content, /token|35,?000/i);
    assert.doesNotMatch(messages.at(-1).content, /removed before any index covered them/);
    assert.ok(texts.some((text) => text.endsWith("turn 2 question about subject2[preceding assistant: #3][#4]")));
  });

  it("gives the current index in the instruction when the summary does not end with it", async () => {
    const { manager, ids } = session(2);
    const first = await live(manager, ids[2], registry(() => "- first (#0)"));
    manager.appendCompaction(first.summary, first.firstKeptEntryId, first.tokensBefore, first.details, true);
    const later = appendTurns(manager, 2, 2);
    const reg = registry(() => "- first (#0)\n- second (#4)");
    await live(manager, later[2], reg);

    assert.match(reg.calls[0].context.messages.at(-1).content, /The current index:\n- first \(#0\)\n\nReturn the complete new index/);
  });

  it("says so when every message leaves", async () => {
    const { manager } = session(2);
    const reg = registry(() => "- x");
    await live(manager, "", reg);
    assert.match(reg.calls[0].context.messages.at(-1).content, /Every message before this one is being removed/);
  });

  it("adds the messages that left the context before any index covered them", async () => {
    const { manager, ids } = session(3);
    manager.appendCompaction("summary by Pi", ids[4], 1000, undefined, false);
    const later = appendTurns(manager, 3, 2);
    const reg = registry(() => "- x");
    await live(manager, later[2], reg);

    const [, json] = reg.calls[0].context.messages.at(-1).content.match(/removed before any index covered them\..*?: (\[.*\])\n/);
    assert.deepEqual(JSON.parse(json).map(({ ref, role }) => [ref, role]), [[0, "user"], [1, "assistant"], [2, "user"], [3, "assistant"]]);
  });

  it("turns a quotation into the number of the message it was copied from", async () => {
    const { manager, ids } = session(3);
    const reg = registry(() => '- subject1 — answered (#2, "turn 1  answer about subject1")\n- subject9 ("never said")');
    const result = await live(manager, ids[4], reg);

    assert.equal(result.details.hybridMemory.text, "- subject1 — answered (#2, #3)\n- subject9");
    assert.equal(result.details.hybridMemory.written.dropped, 1);
  });

  it("falls back to the separate request when the model calls a tool, and records why", async () => {
    const { manager, ids } = session(3);
    const toolCall = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c", name: "bash", arguments: {} }], usage: usage(50, 5) };
    const reg = registry((call) => (call.live ? toolCall : "- recovered"));
    const result = await live(manager, ids[4], reg);

    assert.deepEqual(reg.calls.map((call) => call.live), [true, false]);
    assert.equal(reg.calls[1].input.newlyCompacted.length, 4);
    assert.deepEqual(result.details.hybridMemory.written.reason, "model-response");
    assert.equal(result.details.hybridMemory.text, "- recovered");
    assert.deepEqual([result.usage.input, result.usage.output], [150, 15]);
  });

  it("falls back to the separate request when the model goes on with the task instead of writing the index", async () => {
    const { manager, ids } = session(3);
    const reg = registry((call) => (call.live ? "Next I will run the tests." : "- recovered"));
    const result = await live(manager, ids[4], reg);

    assert.deepEqual(reg.calls.map((call) => call.live), [true, false]);
    assert.deepEqual([result.details.hybridMemory.text, result.details.hybridMemory.written.reason], ["- recovered", "model-response"]);
  });

  it("does not send the separate request after a timeout, which would wait as long again", async (t) => {
    const { manager, ids } = session(3);
    const deadline = new AbortController();
    t.mock.method(AbortSignal, "timeout", () => deadline.signal, { times: 1 });
    const reg = registry(() => {
      deadline.abort(new DOMException("Request deadline expired", "TimeoutError"));
      return new Promise(() => {});
    });
    const result = await live(manager, ids[4], reg);

    assert.equal(reg.calls.length, 1);
    assert.equal(result.details.hybridMemory.reason, "timeout");
  });

  it("aborts its request when it is done, so a provider that paused on a tool call lets go", async () => {
    const { manager, ids } = session(3);
    const reg = registry(() => "- x");
    await live(manager, ids[4], reg);
    assert.equal(reg.calls[0].options.signal.aborted, true);
  });

  it("throws on user cancellation without sending the separate request", async () => {
    const { manager, ids } = session(3);
    const controller = new AbortController();
    const reg = registry(() => { controller.abort(); return new Promise(() => {}); });
    await assert.rejects(live(manager, ids[4], reg, controller.signal), { name: "AbortError" });
    assert.equal(reg.calls.length, 1);
  });
});

describe("writeIndex ahead of the compaction", () => {
  const ahead = (manager, reg, input = { live: liveRequest }) =>
    writeIndex({ branchEntries: manager.getBranch(), session: manager, ...input }, writer(reg), signal());

  it("reads the whole conversation and records the last message it read", async () => {
    const { manager, ids } = session(3);
    const reg = registry(() => "- x (#5)");
    const { record, usage: spent } = await ahead(manager, reg);

    assert.match(reg.calls[0].context.messages.at(-1).content, /The work goes on while you write/);
    const { written, ...rest } = record;
    assert.deepEqual(rest, { status: "ready", text: "- x (#5)", coveredThrough: ids[5], asOf: 5 });
    assert.deepEqual([written.request, written.ahead], ["live", true]);
    assert.deepEqual(spent, usage(100, 10));
  });

  it("distinguishes missing evidence, comparison errors and observed differences across payload reports", async () => {
    const { manager } = session(3);
    const match = { messages: [] };
    const different = { tools: [{ name: "other" }] };
    const unreadable = { tools: [1n] };
    for (const [reports, prefix] of [
      [[], "unverified"], [[match], "matched"], [[unreadable], "unverified"],
      [[unreadable, match], "unverified"], [[match, unreadable], "unverified"],
      [[different, match], undefined], [[match, different], undefined],
    ]) {
      const reg = registry(({ options }) => {
        for (const payload of reports) options.onPayload(payload);
        options.signal.throwIfAborted();
        return "- x";
      }, { reportPayload: false });
      const { record } = await ahead(manager, reg, { live: { ...liveRequest, lastPayload: match } });
      assert.equal(record.status, "ready");
      assert.equal(record.written.prefix, prefix);
      assert.equal(reg.calls[0].options.signal.aborted, true);
    }
  });

  it("reports only the successful attempt's prefix after a rate limit", async () => {
    const { manager } = session(3);
    const reg = registry(({ options }, attempt) => {
      options.onPayload(attempt === 1 ? { tools: [{ name: "other" }] } : { messages: [] });
      options.signal.throwIfAborted();
      if (attempt === 1) throw new Error("429 Too Many Requests");
      return "- x";
    }, { reportPayload: false });
    const { record } = await ahead(manager, reg, { live: { ...liveRequest, lastPayload: { messages: [] } } });
    assert.equal(reg.calls.length, 2);
    assert.equal(record.written.prefix, "matched");
  });

  it("skips Bridge branching only when the instruction carries the old index or missed messages", async () => {
    for (const kind of ["first", "shown", "embedded", "missed"]) {
      const { manager, ids } = session(3);
      if (kind === "shown" || kind === "embedded") {
        const first = await addState(base(ids[2]), { branchEntries: manager.getBranch(), session: manager },
          writer(registry(() => "- first (#0)")), signal());
        if (kind === "shown") compactInto(manager, first);
        else manager.appendCompaction(first.summary, first.firstKeptEntryId, first.tokensBefore, first.details, true);
      }
      if (kind === "missed") manager.appendCompaction("summary", ids[2], 1000, undefined, false);
      const reg = registry(() => "- x (#5)");
      const bridge = (context, signal, send) => send(context, "branch");
      const { record } = await ahead(manager, reg, { live: { ...liveRequest, bridge } });
      assert.equal(record.coveredThrough, ids[5]);
      assert.equal(reg.calls.length, 1);
      const [{ options, context, live }] = reg.calls;
      assert.equal(live, true);
      assert.equal(options.sessionId, kind === "first" || kind === "shown" ? "branch" : liveRequest.options.sessionId);
      const prompt = context.messages.at(-1).content;
      assert.equal(prompt.includes("The current index:\n- first"), kind === "embedded");
      assert.equal(prompt.includes("removed before any index covered"), kind === "missed");
    }
  });

  it("does not borrow a user number for a still visible report covered ahead", async () => {
    const { manager, ids } = session(2);
    const text = "Deploy the selected build";
    const notice = manager.appendCustomMessageEntry("release", text, true);
    const { record } = await ahead(manager, registry(() => "- Worker finished"));
    assert.equal(record.coveredThrough, notice);
    assert.equal(record.asOf, undefined);
    compactInto(manager, { ...base(ids[2]), details: { compactor: "vcc-hybrid", hybridMemory: record } });
    manager.appendMessage(user(text));
    const reg = registry(() => `- Worker ("${text}")\n- User (#4)`);
    const next = await ahead(manager, reg);
    assert.equal(next.record.text, "- Worker\n- User (#4)");
    assert.equal(next.record.asOf, 4);
  });

  it("sends the live conversation only: the separate request would call these messages removed", async () => {
    const { manager } = session(3);
    const reg = registry(() => "Next I will run the tests.");
    const { record } = await ahead(manager, reg);
    assert.deepEqual(reg.calls.map((call) => call.live), [true]);
    assert.deepEqual([record.status, record.reason, record.coveredThrough], ["failed", "model-response", undefined]);

    const none = registry(() => "- x");
    assert.equal((await ahead(manager, none, {})).record.status, "failed");
    assert.equal(none.calls.length, 0);
  });

  it("keeps the as-of number while the same text is carried on, and drops it when a compaction writes", async () => {
    const { manager, ids } = session(3);
    const { record } = await ahead(manager, registry(() => "- x (#5)"));
    compactInto(manager, { ...base(ids[4]), details: { compactor: "vcc-hybrid", hybridMemory: record } });

    // The next compaction removes only messages the index has read, so nothing is written.
    const idle = registry(() => "- unused");
    const carried = await compact(manager, appendTurns(manager, 3, 1)[0], idle);
    assert.equal(idle.calls.length, 0);
    assert.deepEqual([carried.details.hybridMemory.status, carried.details.hybridMemory.asOf], ["ready", 5]);

    const failed = await compact(manager, appendTurns(manager, 4, 1)[0], registry(() => { throw new Error("503 Service Unavailable"); }));
    assert.deepEqual([failed.details.hybridMemory.status, failed.details.hybridMemory.asOf], ["failed", 5]);
    const summary = manager.getBranch().findLast((entry) => entry.type === "compaction").summary;
    assert.match(summary, /\n\n\[State Index\] \(as of #5; later messages are newer\)\n- x \(#5\)$/);

    const written = await compact(manager, appendTurns(manager, 5, 1)[0], registry(() => "- x (#5)\n- y (#7)"));
    assert.equal(written.details.hybridMemory.asOf, undefined);
  });
});

describe("latestState", () => {
  it("reads the latest index vcc-hybrid recorded", async () => {
    const { manager, ids } = session(2);
    await compact(manager, ids[2], registry(() => "- latest"));
    assert.equal(latestState(manager.getBranch()).text, "- latest");
  });

  it("ignores state records written by something other than vcc-hybrid", () => {
    const { manager, ids } = session(2);
    manager.appendCompaction("s", ids[2], 1, { compactor: "other", hybridMemory: { status: "ready", text: "- foreign", coveredThrough: ids[1] } }, true);
    assert.equal(latestState(manager.getBranch()), undefined);
  });

});

describe("sessionWriter", () => {
  const sessionModel = model({ id: "session" });
  const ctx = (overrides = {}) => ({ model: sessionModel, thinkingLevel: "high", modelRegistry: registry(() => ""), ...overrides });

  it("uses the session model and thinking level", () => {
    const writer = sessionWriter(ctx(), { maxRetries: 1 });
    assert.equal(writer.model, sessionModel);
    assert.equal(writer.reasoning, "high");
    assert.deepEqual(writer.retry, { maxRetries: 1 });
  });

  it("leaves reasoning out when thinking is off or the model has none", () => {
    assert.equal(sessionWriter(ctx({ thinkingLevel: "off" }), {}).reasoning, undefined);
    assert.equal(sessionWriter(ctx({ model: model({ id: "mini", reasoning: false }) }), {}).reasoning, undefined);
  });

  it("has no writer without a session model", () => {
    assert.equal(sessionWriter(ctx({ model: undefined }), {}), undefined);
  });
});
