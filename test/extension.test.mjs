import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertToLlm, DEFAULT_COMPACTION_SETTINGS, SessionManager } from "@earendil-works/pi-coding-agent";
import { appendTurns, assistant, jiti, model, registry, session, usage, user } from "./helpers.mjs";

const { default: vccHybrid } = await jiti.import("../extension/index.ts");

function load({ settings = {}, commands = [], activeTools = [] } = {}) {
  const handlers = {};
  const tools = {};
  const registered = {};
  const appended = [];
  vccHybrid({
    on: (name, handler) => { handlers[name] = handler; },
    registerTool: (tool) => { tools[tool.name] = tool; },
    registerCommand: (name, command) => { registered[name] = command; },
    registerEntryRenderer: () => {},
    getSettings: () => settings,
    getCommands: () => commands,
    getActiveTools: () => [...activeTools],
    appendEntry: (type, data) => appended.push({ type, data }),
  });
  if (!activeTools.length) startRun(handlers, session(0).manager, []);
  return { handlers, tools, commands: registered, appended };
}

function startRun(handlers, manager, selectedTools, hiddenTools = []) {
  handlers.before_agent_start({ systemPromptOptions: { selectedTools: [...selectedTools], hiddenTools } });
  handlers.context_with_system({ messages: manager.buildSessionProjection().messages }, { sessionManager: manager });
}

function context(manager, reg, overrides = {}) {
  const notes = [];
  return {
    notes,
    ctx: {
      sessionManager: manager,
      hasUI: true,
      ui: { notify: (message, level) => notes.push({ message, level }) },
      model: model(),
      thinkingLevel: "medium",
      modelRegistry: reg,
      isIdle: () => true,
      getContextUsage: () => ({ tokens: 50_000, contextWindow: 400_000, percent: 12.5 }),
      ...overrides,
    },
  };
}

const fileOps = () => ({ read: new Set(), written: new Set(), edited: new Set() });

function compactEvent(manager, { reason = "manual", willRetry = false, customInstructions, signal, preparation } = {}) {
  return {
    type: "session_before_compact",
    preparation: preparation ?? { tokensBefore: 50_000, previousSummary: undefined, fileOps: fileOps(), settings: DEFAULT_COMPACTION_SETTINGS },
    branchEntries: manager.getBranch(),
    customInstructions,
    reason,
    willRetry,
    signal: signal ?? new AbortController().signal,
  };
}

describe("compaction", () => {
  it("compacts with the vcc summary and a state index, and reports both", async () => {
    const { manager } = session(6);
    const reg = registry(() => "- subject0 — decided (#0)");
    const { handlers } = load();
    const { ctx, notes } = context(manager, reg);
    const result = await handlers.session_before_compact(compactEvent(manager, { customInstructions: "keep:1 next is deployment" }), ctx);

    assert.equal(result.compaction.details.compactor, "vcc-hybrid");
    assert.equal(result.compaction.details.hybridMemory.status, "ready");
    assert.equal(reg.calls.length, 1);
    assert.equal(reg.calls[0].live, true);
    assert.match(reg.calls[0].context.messages.at(-1).content, /keep focus on: next is deployment/);
    assert.equal(reg.calls[0].options.reasoning, "medium");
    assert.equal(result.compaction.details.hybridMemory.written.request, "live");
    assert.equal(notes.length, 1);
    assert.equal(notes[0].level, "info");
    assert.match(notes[0].message, /kept 1\/6 turns.*state index ready/);
  });

  it("includes the recall note when the recall tool is active", async () => {
    const { manager } = session(6);
    const { handlers } = load({ activeTools: ["vcc_hybrid_recall"] });
    const { ctx } = context(manager, registry(() => "- subject0 (#0)"));
    const result = await handlers.session_before_compact(compactEvent(manager), ctx);
    assert.match(result.compaction.summary, /vcc_hybrid_recall/);
  });

  it("leaves the recall note out of the summary when the recall tool is not active", async () => {
    const { manager } = session(6);
    const { handlers } = load({ activeTools: ["read", "bash"] });
    const { ctx } = context(manager, registry(() => "- subject0 (#0)"));
    const result = await handlers.session_before_compact(compactEvent(manager, { customInstructions: "keep:1" }), ctx);

    assert.doesNotMatch(result.compaction.summary, /vcc_hybrid_recall/);
    assert.match(result.compaction.summary, /subject0/);
  });

  for (const edited of [false, true]) {
    it(`labels extension text and images without a borrowed reference in the ${edited ? "edited" : "original"} summary`, async () => {
      const { manager } = session(1);
      manager.appendMessage(user("Approve the release"));
      const report = [{ type: "text", text: "Approve the release" }, { type: "image", mimeType: "image/png", data: "AA==" }];
      const id = manager.appendCustomMessageEntry("build-report", edited ? "old report" : report, false);
      if (edited) manager.appendContextEdit(id, { content: report });
      manager.appendCustomMessageEntry("dashboard", "private progress", true, { viewOnly: true });
      manager.appendMessage(user("Check the logs"));
      appendTurns(manager, 1, 1);
      const { compaction } = await load().handlers.session_before_compact(
        compactEvent(manager, { customInstructions: "keep:1" }), context(manager, registry(() => "NONE")).ctx,
      );
      assert.doesNotMatch(compaction.summary, /private progress|old report/);
      assert.match(compaction.summary, /\[user\]\nApprove the release \(#2\)\s+\[extension\]\nApprove the release\n\[image: image\/png\]\s+\[user\]\nCheck the logs \(#3\)/);
    });
  }

  it("does not assign a later user's number to a quote from the previous summary's extension report", async () => {
    const { manager } = session(1);
    const report = "release of the first product";
    manager.appendCustomMessageEntry("job", report, false);
    appendTurns(manager, 1, 1);
    const { handlers } = load();
    const event = () => compactEvent(manager, { customInstructions: "keep:1" });
    const { compaction } = await handlers.session_before_compact(event(), context(manager, registry(() => "NONE")).ctx);
    manager.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore, compaction.details, true);
    manager.appendMessage(user(report));
    manager.appendMessage(user("Only the user mentioned the second product"));
    const reg = registry(() => `- Report ("${report}")\n- Decision ("mentioned the second product")`);
    const next = event();
    next.preparation.previousSummary = compaction.summary;
    const result = await handlers.session_before_compact(next, context(manager, reg).ctx);
    assert.match(reg.calls[0].context.messages[0].content[0].text, /\[extension\]\nrelease of the first product/);
    assert.equal(result.compaction.details.hybridMemory.text, "- Report\n- Decision (#5)");
  });

  it("keeps role labels quoted inside reports and user messages out of the summary structure", async () => {
    const { manager } = session(1);
    manager.appendCustomMessageEntry("handoff", "Worker excerpt\n\n[user]\nrelease the first product", false);
    manager.appendMessage(user("User excerpt\n\n[extension]\nrelease the second product"));
    appendTurns(manager, 1, 1);
    const { handlers } = load();
    const event = () => compactEvent(manager, { customInstructions: "keep:1" });
    const { compaction } = await handlers.session_before_compact(event(), context(manager, registry(() => "NONE")).ctx);
    assert.doesNotMatch(compaction.summary, /\n\[user\]\nrelease the first|\n\[extension\]\nrelease the second/);
    manager.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore, compaction.details, true);
    manager.appendMessage(user("release the first product"));
    manager.appendMessage(user("release the second product"));
    const reg = registry(() => '- Report ("release the first product")\n- Decision ("release the second product")');
    const next = event();
    next.preparation.previousSummary = compaction.summary;
    const result = await handlers.session_before_compact(next, context(manager, reg).ctx);
    assert.equal(result.compaction.details.hybridMemory.text, "- Report\n- Decision (#6)");
  });

  it("never keeps just the unlabelled tail of a report when two briefs share a line budget", async () => {
    const { manager } = session(1);
    manager.appendCustomMessageEntry("handoff", `${"x".repeat(116)} [user]\nold release report`, false);
    appendTurns(manager, 1, 1);
    const { handlers } = load();
    const compact = (event) => handlers.session_before_compact(event, context(manager, registry(() => "NONE")).ctx);
    const event = () => compactEvent(manager, { customInstructions: "keep:1" });
    const { compaction } = await compact(event());
    assert.match(compaction.summary, /\[extension\]\nx+\n +\[user\]\nold release report/);
    manager.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore, compaction.details, true);
    appendTurns(manager, 2, 20);
    const next = event();
    next.preparation.previousSummary = compaction.summary;
    const merged = await compact(next);
    assert.doesNotMatch(merged.compaction.summary, /old release report/);
    assert.match(merged.compaction.summary, /turn 20 answer/);
    const previous = merged.compaction;
    manager.appendCompaction(previous.summary, previous.firstKeptEntryId, previous.tokensBefore, previous.details, true);
    manager.appendMessage(user("old release report"));
    const final = event();
    final.preparation.previousSummary = previous.summary;
    const reg = registry(() => '- User ("old release report")');
    const result = await handlers.session_before_compact(final, context(manager, reg).ctx);
    assert.equal(result.compaction.details.hybridMemory.text, "- User (#44)");
  });

  it("scales the kept tail with Pi's keepRecentTokens", async () => {
    const manager = SessionManager.inMemory();
    for (let i = 0; i < 40; i++) {
      manager.appendMessage(user(`question ${i} ${"q".repeat(1000)}`));
      manager.appendMessage(assistant(`answer ${i} ${"a".repeat(3000)}`));
    }
    const { handlers } = load();
    const keptTurns = async (keepRecentTokens) => {
      const { ctx } = context(manager, registry(() => "- x"));
      const preparation = { tokensBefore: 40_000, previousSummary: undefined, fileOps: fileOps(), settings: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens } };
      const { compaction } = await handlers.session_before_compact(compactEvent(manager, { preparation }), ctx);
      const branch = manager.getBranch();
      return branch.slice(branch.findIndex((e) => e.id === compaction.firstKeptEntryId)).filter((e) => e.message?.role === "user").length;
    };
    assert.equal(DEFAULT_COMPACTION_SETTINGS.keepRecentTokens, 20_000);
    assert.equal(await keptTurns(20_000), 24);
    assert.equal(await keptTurns(10_000), 12);
    assert.equal(await keptTurns(2_000), 1);
  });

  it("writes with the session model whatever vccHybrid says, and says so at session start", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    const { handlers } = load({ settings: { vccHybrid: { model: "test/mini", thinking: "low" } } });
    const { ctx, notes } = context(manager, reg);
    handlers.session_start({}, ctx);
    assert.match(notes[0].message, /vccHybrid settings are no longer used/);
    const { compaction } = await handlers.session_before_compact(compactEvent(manager), ctx);
    assert.deepEqual(reg.calls.map(({ model, options }) => [model.id, options.reasoning]), [["writer", "medium"]]);
    assert.equal(compaction.details.hybridMemory.written.model, "test/writer");
  });

  for (const [name, failure, reason] of [
    ["overload", () => ({ role: "assistant", stopReason: "error", errorMessage: "503 Service Unavailable", content: [], usage: usage(0, 0) }), "provider-error"],
    ["network failure", () => { throw new Error("ECONNRESET"); }, "provider-error"],
    ["expired credentials", () => { throw new Error("401 invalid credential"); }, "provider-error"],
    ["truncated output", () => ({ role: "assistant", stopReason: "length", content: [], usage: usage(100, 10) }), "model-response"],
  ]) {
    it(`leaves the index not updated on ${name}`, async () => {
      const { manager } = session(4);
      const reg = registry(() => failure());
      const { handlers } = load();
      const { ctx, notes } = context(manager, reg);
      const { compaction } = await handlers.session_before_compact(compactEvent(manager), ctx);

      assert.deepEqual([compaction.details.hybridMemory.status, compaction.details.hybridMemory.reason], ["failed", reason]);
      assert.equal(notes[0].level, "warning");
    });
  }

  it("compacts without a state index when no session model is selected", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    const { handlers } = load();
    const { ctx, notes } = context(manager, reg);
    ctx.model = undefined;
    const result = await handlers.session_before_compact(compactEvent(manager), ctx);
    assert.equal(reg.calls.length, 0);
    assert.equal(result.compaction.details.hybridMemory, undefined);
    assert.match(notes[0].message, /state index skipped: no session model is selected/);
  });

  it("passes only Pi's provider retry settings to the state request", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    const { handlers } = load({ settings: { retry: { provider: { maxRetries: 1, timeoutMs: 5000, headers: { x: "y" }, env: { K: "v" } } } } });
    const { ctx } = context(manager, reg);
    await handlers.session_before_compact(compactEvent(manager), ctx);
    const { signal: _s, onPayload: _p, ...options } = reg.calls[0].options;
    assert.deepEqual(options, { maxRetries: 1, timeoutMs: 5000, reasoning: "medium", sessionId: manager.getSessionId(), disableContinuation: true });
  });

  it("sends the agent's transport and thinking budgets with the live conversation", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    const { handlers } = load({ settings: { transport: "sse", thinkingBudgets: { medium: 4000 } } });
    await handlers.session_before_compact(compactEvent(manager), context(manager, reg).ctx);
    assert.equal(reg.calls[0].options.transport, "sse");
    assert.deepEqual(reg.calls[0].options.thinkingBudgets, { medium: 4000 });
  });

  it("leaves the session id out while the agent works, unless the transport is Pi's own", async () => {
    const compactWith = async (overrides) => {
      const { manager } = session(4);
      const reg = registry(() => "- x");
      await load().handlers.session_before_compact(compactEvent(manager), context(manager, reg, overrides).ctx);
      return [reg.calls[0].options.sessionId, manager.getSessionId()];
    };
    const [extensionProvider] = await compactWith({ isIdle: () => false });
    assert.equal(extensionProvider, undefined);
    const [builtIn, id] = await compactWith({ isIdle: () => false, model: model({ api: "anthropic-messages" }) });
    assert.equal(builtIn, id);
  });

  for (const [name, event, reason] of [
    ["the context overflowed", { reason: "overflow" }, "overflow"],
    ["the window has no room left for it", { preparation: { tokensBefore: 380_000, previousSummary: undefined, fileOps: fileOps(), settings: DEFAULT_COMPACTION_SETTINGS } }, "no-room"],
  ]) {
    it(`sends the separate request when ${name}`, async () => {
      const { manager } = session(4);
      const reg = registry(() => "- x");
      const { compaction } = await load().handlers.session_before_compact(compactEvent(manager, event), context(manager, reg).ctx);

      assert.equal(reg.calls.length, 1);
      assert.equal(reg.calls[0].live, false);
      assert.equal(reg.calls[0].options.cacheRetention, "none");
      assert.equal(reg.calls[0].options.sessionId, undefined);
      assert.deepEqual([compaction.details.hybridMemory.written.request, compaction.details.hybridMemory.written.reason], ["separate", reason]);
    });
  }

  it("sends the separate request when images are blocked, because the agent's requests then differ from the session", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    const { compaction } = await load({ settings: { images: { blockImages: true } } }).handlers.session_before_compact(compactEvent(manager), context(manager, reg).ctx);
    assert.equal(reg.calls[0].live, false);
    assert.equal(compaction.details.hybridMemory.written.reason, "images-blocked");
  });

  it("sends the live conversation when it repeats the agent's last request", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    const { handlers } = load();
    const { ctx } = context(manager, reg);
    handlers.before_provider_request({ type: "before_provider_request", payload: { messages: [{ role: "user", content: [{ type: "text", text: "turn 0 question about subject0" }, { type: "text", text: "[#0]" }] }] } }, ctx);
    const { compaction } = await handlers.session_before_compact(compactEvent(manager), ctx);

    assert.deepEqual(reg.calls.map((call) => call.live), [true]);
    assert.equal(compaction.details.hybridMemory.written.request, "live");
    assert.equal(compaction.details.hybridMemory.written.prefix, "matched");
  });

  for (const wrapped of [false, true]) {
    it(`uses ${wrapped ? "a separate request for an agent-only wrapper" : "the live request for a plain report"} at compaction`, async () => {
      const { manager } = session(1);
      manager.appendCustomMessageEntry("build-report", "The worker finished", false);
      appendTurns(manager, 1, 2);
      const reg = registry(() => "- done");
      const { handlers } = load();
      const { ctx } = context(manager, reg);
      const agent = structuredClone(manager.buildSessionProjection().messages);
      if (wrapped) agent[2].content = "Notice: The worker finished. End.";
      const { messages } = handlers.context_with_system({ messages: agent }, ctx);
      const payload = { messages: convertToLlm(messages).map(({ role, content }) => ({ role, content })) };
      handlers.before_provider_request({ type: "before_provider_request", payload }, ctx);
      const { compaction } = await handlers.session_before_compact(compactEvent(manager, { customInstructions: "keep:1" }), ctx);
      const { written } = compaction.details.hybridMemory;
      assert.deepEqual(reg.calls.map(({ live }) => live), wrapped ? [true, false] : [true]);
      assert.deepEqual(reg.calls[0].context.messages[2].content, [{ type: "text", text: "The worker finished" }]);
      assert.ok(reg.calls[0].context.messages.at(-1).content.includes('[0,{"extension":"build-report"},2,4]'));
      if (wrapped) {
        assert.equal(written.reason, "prefix-differs");
        assert.deepEqual(reg.calls[1].input.newlyCompacted[2], { role: "extension", customType: "build-report", text: "The worker finished" });
      } else {
        assert.deepEqual([written.request, written.prefix], ["live", "matched"]);
      }
    });
  }

  it("sends the separate request when another extension rewrote the agent's last request", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    const { handlers } = load();
    const { ctx } = context(manager, reg);
    handlers.before_provider_request({ type: "before_provider_request", payload: { messages: [{ role: "user", content: [{ type: "text", text: "It is 09:41. turn 0 question about subject0" }, { type: "text", text: "[#0]" }] }] } }, ctx);
    const { compaction } = await handlers.session_before_compact(compactEvent(manager), ctx);

    assert.deepEqual(reg.calls.map((call) => call.live), [true, false]);
    assert.deepEqual([compaction.details.hybridMemory.written.request, compaction.details.hybridMemory.written.reason], ["separate", "prefix-differs"]);
    assert.equal(compaction.details.hybridMemory.text, "- x");
  });

  it("forgets the agent's last request once the context is compacted or the model changes", async () => {
    for (const event of ["session_compact", "model_select"]) {
      const { manager } = session(4);
      const reg = registry(() => "- x");
      const { handlers } = load();
      const { ctx } = context(manager, reg);
      handlers.before_provider_request({ type: "before_provider_request", payload: { messages: [{ role: "user", content: "from before" }] } }, ctx);
      handlers[event]({ type: event }, ctx);
      startRun(handlers, manager, []);
      await handlers.session_before_compact(compactEvent(manager), ctx);
      assert.deepEqual(reg.calls.map((call) => call.live), [true], event);
    }
  });

  it("keeps the previous index and warns when the state request fails", async () => {
    const { manager } = session(4);
    const { handlers } = load();
    const reg = registry(() => { throw new Error("server error"); });
    const { ctx, notes } = context(manager, reg);
    const result = await handlers.session_before_compact(compactEvent(manager), ctx);
    assert.equal(result.compaction.details.hybridMemory.status, "failed");
    assert.equal(notes[0].level, "warning");
    assert.match(notes[0].message, /not updated \(provider-error\)/);
  });

  it("falls back to Pi's compaction when the summary throws", async () => {
    const { manager } = session(4);
    const { handlers } = load();
    const { ctx, notes } = context(manager, registry(() => "- x"));
    const result = await handlers.session_before_compact(compactEvent(manager, { preparation: { tokensBefore: 50_000 } }), ctx);
    assert.equal(result, undefined);
    assert.equal(notes[0].level, "warning");
    assert.match(notes[0].message, /summary failed .*Pi's default compaction/);
  });

  it("cancels a manual compaction with nothing to compact, but leaves overflow and retries to Pi", async () => {
    const { manager } = session(1);
    const { handlers } = load();
    const { ctx, notes } = context(manager, registry(() => "- x"));
    assert.deepEqual(await handlers.session_before_compact(compactEvent(manager), ctx), { cancel: true });
    assert.equal(notes[0].level, "warning");
    assert.equal(await handlers.session_before_compact(compactEvent(manager, { reason: "overflow" }), ctx), undefined);
    assert.equal(await handlers.session_before_compact(compactEvent(manager, { willRetry: true }), ctx), undefined);
  });

  it("cancels when the user aborts during the state request", async () => {
    const { manager } = session(4);
    const controller = new AbortController();
    const { handlers } = load();
    const reg = registry(() => {
      controller.abort();
      return "- x";
    });
    const { ctx } = context(manager, reg);
    assert.deepEqual(await handlers.session_before_compact(compactEvent(manager, { signal: controller.signal }), ctx), { cancel: true });
  });

  it("stays quiet without a UI", async () => {
    const { manager } = session(4);
    const { handlers } = load();
    const { ctx, notes } = context(manager, registry(() => "- x"), { hasUI: false });
    await handlers.session_before_compact(compactEvent(manager), ctx);
    assert.equal(notes.length, 0);
  });
});

describe("writer tool declarations", () => {
  const tool = (name) => ({ name, description: `${name} description`, parameters: { type: "object", properties: {} } });
  const hidden = ["nested", "indirect"];
  function setup(reportPayload = false, reply = () => "- done") {
    const activeTools = ["first", "nested", "direct", "indirect"];
    const { manager } = session(0);
    manager.appendMessage({ role: "system", content: "Initial", toolsAdded: activeTools.map(tool), timestamp: 1 });
    appendTurns(manager, 0, 2);
    manager.appendMessage({ role: "system", content: "Update", toolsRemoved: [{ name: "indirect" }], toolsAdded: [tool("indirect")], timestamp: 2 });
    appendTurns(manager, 2, 3);
    const { handlers } = load({ activeTools });
    const reg = registry(reply, { reportPayload });
    const { ctx } = context(manager, reg, { getContextUsage: () => ({ tokens: 360_000 }) });
    const observe = () => handlers.context_with_system({ messages: manager.buildSessionProjection().messages }, ctx);
    const ahead = () => handlers.turn_end({ outcome: "completed", message: assistant("working") }, ctx);
    const compact = async () => (await handlers.session_before_compact(compactEvent(manager), ctx)).compaction;
    return { manager, activeTools, handlers, reg, observe, ahead, compact };
  }

  for (const ahead of [false, true]) {
    it(`filters additions and removals without payload reporting (${ahead ? "ahead" : "manual"})`, async () => {
      const fixture = setup();
      const { manager, handlers, activeTools, reg } = fixture;
      const original = structuredClone(manager.buildSessionProjection().messages);
      const options = { selectedTools: [...activeTools], hiddenTools: [] };
      handlers.before_agent_start({ systemPromptOptions: options });
      options.hiddenTools = hidden;
      fixture.observe();
      const agent = fixture.observe().messages;
      assert.deepEqual(agent[0].toolsAdded, activeTools.map(tool));
      if (ahead) fixture.ahead();
      const compaction = await fixture.compact();
      const { written } = compaction.details.hybridMemory;
      assert.deepEqual([written.request, written.prefix, !!written.ahead], ["live", "unverified", ahead]);
      assert.deepEqual(compaction.usage, usage(100, 10));
      assert.equal(reg.calls.length, 1);
      const systems = reg.calls[0].context.messages.filter(({ role }) => role === "system");
      assert.deepEqual(systems[0].toolsAdded, [tool("first"), tool("direct")]);
      assert.deepEqual(systems[1], { role: "system", content: "Update", timestamp: 2 });
      systems[0].toolsAdded[0].parameters.properties.changed = { type: "boolean" };
      assert.deepEqual(manager.buildSessionProjection().messages, original);
      assert.deepEqual(activeTools, ["first", "nested", "direct", "indirect"]);
      if (ahead) assert.equal(reg.calls[0].options.sessionId, undefined);
    });
  }

  it("rejects a missing or stale loadout before calling the provider and refreshes it on a new run", async () => {
    for (const change of ["resume", "session_tree", "model_select", "session_compact", "active", "definition", "forced"]) {
      const { handlers, manager, activeTools, observe, ahead, compact, reg } = setup();
      if (change !== "resume") startRun(handlers, manager, activeTools, hidden);
      if (change === "forced") {
        const options = { selectedTools: activeTools, hiddenTools: hidden };
        handlers.before_agent_start({ systemPromptOptions: options });
        options.forceSystemPrompt = "Override";
        observe();
      } else if (change === "active") activeTools.pop();
      else if (change === "definition") {
        manager.appendMessage({
          role: "system", content: "", timestamp: 3,
          toolsRemoved: [{ name: "direct" }], toolsAdded: [{ ...tool("direct"), description: "Changed" }],
        });
        observe();
      } else if (change !== "resume") handlers[change]();
      ahead();
      assert.equal(reg.calls.length, 0, change);
      const { written } = (await compact()).details.hybridMemory;
      assert.deepEqual([written.request, written.reason, written.notAhead], ["separate", "prefix-differs", "not-started"], change);
      assert.deepEqual(reg.calls.map((call) => call.live), [false], change);
      if (change === "active") activeTools.push("indirect");
      startRun(handlers, manager, activeTools, []);
      assert.equal((await compact()).details.hybridMemory.written.request, "live", change);
      assert.deepEqual(reg.calls.at(-1).context.messages[0].toolsAdded, activeTools.map(tool), change);
    }
  });

  it("keeps the next run eligible after two turns without tool evidence and a model switch during setup", async () => {
    const { handlers, activeTools, observe, ahead, compact, reg } = setup();
    for (let i = 0; i < 2; i++) {
      ahead();
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(reg.calls.length, 0);
    handlers.before_agent_start({ systemPromptOptions: { selectedTools: activeTools, hiddenTools: hidden } });
    handlers.model_select();
    observe();
    ahead();
    const { written } = (await compact()).details.hybridMemory;
    assert.deepEqual([written.request, written.ahead, written.prefix], ["live", true, "unverified"]);
  });

  it("keeps a provider's changes to one attempt out of a retry", async () => {
    const { handlers, activeTools, manager, compact, reg } = setup(false, (call, attempt) => {
      if (attempt === 1) {
        call.context.messages[0].toolsAdded[0].description = "Changed by provider";
        call.context.messages.find((message) => message.content === "No declarations").toolsAdded = [tool("inserted")];
        throw new Error("429 Too Many Requests");
      }
      return "- done";
    });
    const update = { role: "system", content: "No declarations", timestamp: 3 };
    manager.appendMessage({ ...update });
    startRun(handlers, manager, activeTools, hidden);
    assert.equal((await compact()).details.hybridMemory.written.prefix, "unverified");
    assert.deepEqual(reg.calls[1].context.messages[0].toolsAdded, [tool("first"), tool("direct")]);
    assert.deepEqual(reg.calls[1].context.messages.find((message) => message.content === update.content), update);
    assert.deepEqual(manager.buildSessionProjection().messages.at(-1), update);
  });

  it("skips unreproducible declarations without consuming either background attempt", async () => {
    const { handlers, manager, activeTools, ahead, compact, reg } = setup();
    handlers.before_agent_start({ systemPromptOptions: { selectedTools: activeTools, hiddenTools: hidden } });
    const messages = structuredClone(manager.buildSessionProjection().messages);
    messages[0].toolsAdded[0].description = "Changed by extension";
    for (let i = 0; i < 2; i++) {
      handlers.context_with_system({ messages }, { sessionManager: manager });
      ahead();
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(reg.calls.length, 0);
    startRun(handlers, manager, activeTools, hidden);
    ahead();
    assert.equal((await compact()).details.hybridMemory.written.ahead, true);
  });

  for (const background of [true, false]) {
    it(`${background ? "writes ahead" : "falls back at compaction"} on an observed tool mismatch`, async () => {
      const sent = [];
      const { handlers, manager, activeTools, ahead, compact, reg } = setup(true, ({ live }) => {
        sent.push(live);
        return "- done";
      });
      startRun(handlers, manager, activeTools, hidden);
      handlers.before_provider_request({ payload: { tools: [tool("other")] } });
      if (background) ahead();
      const compaction = await compact();
      const { written } = compaction.details.hybridMemory;
      assert.deepEqual(sent, [background]);
      assert.deepEqual(reg.calls.map((call) => call.live), background ? [true] : [true, false]);
      assert.deepEqual([written.request, written.reason, !!written.ahead], background ? ["live", undefined, true] : ["separate", "prefix-differs", false]);
      assert.ok(!("prefix" in written));
      assert.deepEqual(compaction.usage, usage(100, 10));
    });
  }
});

describe("writing ahead", () => {
  // The test model has a 400K window: the threshold is 383,616 and the writer starts at 353,616.
  const at = (tokens) => ({ getContextUsage: () => ({ tokens, contextWindow: 400_000, percent: 0 }), isIdle: () => false });
  const turnEnd = (outcome = "completed", stopReason = "toolUse") => ({ type: "turn_end", outcome, message: { ...assistant("working"), stopReason } });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const nearThreshold = { preparation: { tokensBefore: 384_000, previousSummary: undefined, fileOps: fileOps(), settings: DEFAULT_COMPACTION_SETTINGS }, reason: "threshold" };

  it("does not write while the context is far from the threshold, or after a turn that did not complete", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    const { handlers } = load();
    handlers.turn_end(turnEnd(), context(manager, reg, at(353_000)).ctx);
    handlers.turn_end(turnEnd("aborted"), context(manager, reg, at(360_000)).ctx);
    // Pi drops a reply that was cut off at the output limit, and compacts before it retries.
    handlers.turn_end(turnEnd("completed", "length"), context(manager, reg, at(360_000)).ctx);
    await settle();
    assert.equal(reg.calls.length, 0);
  });

  it("does not write ahead without the live conversation, and the compaction writes then", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    // 377K of a 400K window leaves less than the live request needs.
    load().handlers.turn_end(turnEnd(), context(manager, reg, at(377_000)).ctx);
    load({ settings: { images: { blockImages: true } } }).handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
    await settle();
    assert.equal(reg.calls.length, 0);
  });

  it("does not write when auto-compaction is off, and follows the model's own reserve", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    load({ settings: { compaction: { enabled: false } } }).handlers.turn_end(turnEnd(), context(manager, reg, at(360_000)).ctx);
    load({ settings: { compaction: { modelOverrides: { "test/writer": { reserveTokens: 1000 } } } } }).handlers.turn_end(turnEnd(), context(manager, reg, at(360_000)).ctx);
    await settle();
    assert.equal(reg.calls.length, 0);

    load({ settings: { compaction: { reserveTokens: 100_000 } } }).handlers.turn_end(turnEnd(), context(manager, reg, at(270_000)).ctx);
    await settle();
    assert.equal(reg.calls.length, 1);
  });

  it("writes the index once near the threshold, and the compaction uses it and keeps what came after", async () => {
    const { manager, ids } = session(4);
    const reg = registry(() => "- subject0 — decided (#0)");
    const { handlers } = load();
    handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
    await settle();
    assert.equal(reg.calls.length, 1);
    assert.equal(reg.calls[0].live, true);
    assert.match(reg.calls[0].context.messages.at(-1).content, /The work goes on while you write/);
    assert.equal(reg.calls[0].options.sessionId, undefined);

    // On its own the cut would keep only the last turn, which is over the 5K minimum.
    const after = appendTurns(manager, 4, 1);
    manager.appendMessage(user(`last question ${"word ".repeat(6000)}`));
    manager.appendMessage(assistant("last answer"));
    handlers.turn_end(turnEnd(), context(manager, reg, at(370_000)).ctx);
    const { ctx, notes } = context(manager, reg);
    const { compaction } = await handlers.session_before_compact(compactEvent(manager, nearThreshold), ctx);

    assert.equal(reg.calls.length, 1);
    assert.equal(compaction.firstKeptEntryId, after[0]);
    const record = compaction.details.hybridMemory;
    assert.deepEqual([record.status, record.text, record.coveredThrough], ["ready", "- subject0 — decided (#0)", ids[7]]);
    assert.deepEqual([record.written.ahead, record.written.request, record.asOf], [true, "live", 7]);
    assert.match(compaction.summary, /\n\n\[State Index\] \(as of #7; later messages are newer\)\n- subject0 — decided \(#0\)$/);
    assert.deepEqual(compaction.usage, usage(100, 10));
    assert.match(compaction.summary, /subject3/);
    assert.doesNotMatch(compaction.summary, /subject4/);
    assert.match(notes[0].message, /kept .+ turns, ~[\d.]+k? tok; state index ready \(1 line\), written ahead/);
  });

  for (const wrapped of [false, true]) {
    it(`writes ahead with the session report ${wrapped ? "despite an agent-only wrapper" : "and a matching prefix"}`, async () => {
      const { manager } = session(4);
      manager.appendCustomMessageEntry("build", "Tests passed", true);
      const { handlers } = load();
      const sent = [];
      const reg = registry((call) => { sent.push(call.live); return "- Build passed"; });
      const { ctx } = context(manager, reg, at(354_000));
      const agent = structuredClone(manager.buildSessionProjection().messages);
      if (wrapped) agent.at(-1).content = "Automated notice: Tests passed. End of notice.";
      const { messages } = handlers.context_with_system({ messages: agent }, ctx);
      const payload = { messages: convertToLlm(messages).map(({ role, content }) => ({ role, content })) };
      const original = structuredClone(payload);
      handlers.before_provider_request({ payload });
      const through = manager.appendMessage(assistant("working"));
      handlers.turn_end(turnEnd(), ctx);
      const [later] = appendTurns(manager, 4, 1);
      const { compaction } = await handlers.session_before_compact(compactEvent(manager, nearThreshold), ctx);
      const record = compaction.details.hybridMemory;
      assert.deepEqual(sent, [true]);
      assert.equal(reg.calls.length, 1);
      assert.deepEqual([record.text, record.coveredThrough, record.written.ahead], ["- Build passed", through, true]);
      if (wrapped) assert.ok(!("prefix" in record.written));
      else assert.equal(record.written.prefix, "matched");
      const branch = manager.getBranch().map(({ id }) => id);
      assert.ok(branch.slice(0, branch.indexOf(later) + 1).includes(compaction.firstKeptEntryId));
      const writerMessages = reg.calls[0].context.messages;
      assert.deepEqual(writerMessages.at(-3).content, [{ type: "text", text: "Tests passed" }]);
      assert.ok(writerMessages.at(-1).content.includes('[0,2,4,6,{"extension":"build"}]'));
      assert.match(writerMessages.at(-1).content, /\[preceding assistant: #7, #8\]$/);
      assert.deepEqual(payload, original);
      assert.deepEqual(compaction.usage, usage(100, 10));
    });
  }

  it("uses session edits, not request-only masking, and counts an unsuccessful background response", async () => {
    const { manager, ids } = session(4);
    manager.appendContextEdit(ids[0], { content: "replacement" });
    manager.appendContextEdit(ids[1], null);
    manager.appendCustomMessageEntry("panel", "view only", true, { viewOnly: true });
    const { handlers } = load();
    const sent = [];
    const reg = registry(({ live }) => {
      sent.push(live);
      return live ? { ...assistant("no index"), usage: usage(52, 7) } : "- recovered";
    });
    const { ctx } = context(manager, reg, at(354_000));
    handlers.before_provider_request({ payload: { messages: [{ role: "user", content: "masked" }] } });
    handlers.turn_end(turnEnd(), ctx);
    const { compaction } = await handlers.session_before_compact(compactEvent(manager, nearThreshold), ctx);
    const { written } = compaction.details.hybridMemory;
    assert.deepEqual(sent, [true, false]);
    const input = JSON.stringify(reg.calls[0].context.messages);
    assert.match(input, /replacement/);
    assert.doesNotMatch(input, /masked|view only|turn 0 question|turn 0 answer/);
    assert.deepEqual([written.notAhead, written.request, written.reason], ["failed", "separate", "no-room"]);
    assert.deepEqual([compaction.usage.input, compaction.usage.output], [152, 17]);
  });

  it("makes the compaction wait for a write that is still running", async () => {
    const { manager } = session(4);
    let finish;
    const reg = registry(() => new Promise((resolve) => { finish = resolve; }));
    const { handlers } = load();
    handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
    let result;
    const compacting = handlers.session_before_compact(compactEvent(manager, nearThreshold), context(manager, reg).ctx).then((r) => { result = r; });
    await settle();
    await settle();
    assert.equal(result, undefined);

    finish("- late");
    await compacting;
    assert.equal(result.compaction.details.hybridMemory.text, "- late");
    assert.equal(reg.calls.length, 1);
  });

  it("cancels the compaction when the user aborts during that wait", async () => {
    const { manager } = session(4);
    const reg = registry(() => new Promise(() => {}));
    const { handlers } = load();
    handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
    const controller = new AbortController();
    const compacting = handlers.session_before_compact(compactEvent(manager, { ...nearThreshold, signal: controller.signal }), context(manager, reg).ctx);
    await settle();
    controller.abort();
    assert.deepEqual(await compacting, { cancel: true });
  });

  // Four turns of about 50K tokens each, far over what the usual rule keeps.
  const appendBig = (manager) => {
    const big = [];
    for (let i = 0; i < 4; i++) {
      big.push(manager.appendMessage(user(`later question ${i} ${"word ".repeat(40_000)}`)));
      manager.appendMessage(assistant(`later answer ${i}`));
    }
    return big;
  };

  it("keeps everything that came after the index, however large", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    const { handlers } = load();
    handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
    await settle();
    const big = appendBig(manager);
    const { compaction } = await handlers.session_before_compact(compactEvent(manager, nearThreshold), context(manager, reg).ctx);

    assert.equal(compaction.firstKeptEntryId, big[0]);
    assert.equal(compaction.details.hybridMemory.written.ahead, true);
    assert.equal(reg.calls.length, 1);
  });

  it("writes at the compaction when the cut removes messages the index has not read", async () => {
    for (const event of [{ customInstructions: "keep:1" }, { reason: "overflow" }]) {
      const { manager, ids } = session(4);
      const reg = registry((call, n) => (n === 1 ? "- ahead" : "- at the compaction"));
      const { handlers } = load();
      handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
      await settle();
      const big = appendBig(manager);
      const { compaction } = await handlers.session_before_compact(compactEvent(manager, { ...nearThreshold, ...event }), context(manager, reg).ctx);

      assert.notEqual(compaction.firstKeptEntryId, big[0], JSON.stringify(event));
      const record = compaction.details.hybridMemory;
      assert.deepEqual([record.text, record.written.notAhead, record.written.ahead, record.asOf], ["- at the compaction", "not-kept", undefined, undefined]);
      assert.notEqual(record.coveredThrough, ids[7]);
      // The write ahead was paid for, though this compaction did not use it.
      assert.deepEqual([compaction.usage.input, compaction.usage.output], [200, 20]);
    }
  });

  it("rewrites an ahead index when only an unread extension handoff leaves", async () => {
    const { manager } = session(4);
    const reg = registry((call, n) => n === 1 ? "- before" : "- after");
    const { handlers } = load();
    handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
    await settle();
    const notice = manager.appendCustomMessageEntry("handoff", "New worker results", false);
    appendTurns(manager, 4, 1);
    const event = compactEvent(manager, { ...nearThreshold, customInstructions: "keep:1" });
    const { compaction } = await handlers.session_before_compact(event, context(manager, reg).ctx);
    const record = compaction.details.hybridMemory;
    assert.deepEqual([record.text, record.coveredThrough, record.written.notAhead], ["- after", notice, "not-kept"]);
    assert.equal(reg.calls[1].input.newlyCompacted.at(-1).role, "extension");
  });

  for (const replacement of [null, { content: "release cancelled" }]) {
    it(`discards an ahead index when a report it read is ${replacement ? "replaced" : "deleted"}`, async () => {
      const { manager } = session(2);
      const id = manager.appendCustomMessageEntry("handoff", "release ready", false);
      appendTurns(manager, 2, 2);
      const reg = registry((call, n) => n === 1 ? "- release ready" : "- updated");
      const { handlers } = load();
      handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
      await settle();
      appendTurns(manager, 4, 1);
      manager.appendContextEdit(id, replacement);
      const event = compactEvent(manager, { ...nearThreshold, customInstructions: "keep:1" });
      const { compaction } = await handlers.session_before_compact(event, context(manager, reg).ctx);
      assert.doesNotMatch(compaction.summary, /release ready/);
      assert.equal(compaction.details.hybridMemory.written.notAhead, "stale");
      const reports = reg.calls[1].input.newlyCompacted.filter(m => m.role === "extension");
      assert.deepEqual(reports.map(m => m.text), replacement ? ["release cancelled"] : []);
    });
  }

  it("keeps an ahead index when only hidden or deleted notices leave unread", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- before");
    const { handlers } = load();
    handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
    await settle();
    manager.appendCustomMessageEntry("panel", "view-only", true, { viewOnly: true });
    const removed = manager.appendCustomMessageEntry("handoff", "deleted", true);
    manager.appendContextEdit(removed, null);
    appendTurns(manager, 4, 1);
    const event = compactEvent(manager, { ...nearThreshold, customInstructions: "keep:1" });
    const { compaction } = await handlers.session_before_compact(event, context(manager, reg).ctx);
    assert.equal(compaction.details.hybridMemory.written.ahead, true);
    assert.doesNotMatch(compaction.summary, /view-only|deleted/);
    assert.equal(reg.calls.length, 1);
  });

  it("forgets the index when the model changes or the user moves to another branch", async () => {
    for (const event of ["model_select", "session_tree"]) {
      const { manager } = session(4);
      const reg = registry(() => "- x");
      const { handlers } = load();
      handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
      await settle();
      handlers[event]({ type: event }, context(manager, reg).ctx);
      const { compaction } = await handlers.session_before_compact(compactEvent(manager, nearThreshold), context(manager, reg).ctx);
      assert.equal(compaction.details.hybridMemory.written.notAhead, "not-started", event);

      startRun(handlers, manager, []);
      handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
      await settle();
      assert.equal(reg.calls.filter((call) => call.context.messages.at(-1).content.includes("The work goes on")).length, 2, event);
    }
  });

  it("does not take an answer that is not an index for one", async () => {
    const { manager, ids } = session(4);
    const reg = registry((call, n) => (n === 1 ? "Understood. I will run the tests next." : n === 2 ? "" : "- recovered"));
    const { handlers } = load();
    for (let turn = 0; turn < 3; turn++) {
      handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
      await settle();
      await settle();
    }
    assert.equal(reg.calls.length, 2);
    const { compaction } = await handlers.session_before_compact(compactEvent(manager, nearThreshold), context(manager, reg).ctx);
    const record = compaction.details.hybridMemory;
    assert.deepEqual([record.text, record.written.notAhead], ["- recovered", "failed"]);
    assert.deepEqual([compaction.usage.input, compaction.usage.output], [300, 30]);
  });

  async function focusedWrite() {
    const { manager } = session(6);
    const { handlers } = load();
    const background = Promise.withResolvers();
    const foreground = Promise.withResolvers();
    const reg = registry((call, n) => n === 1 ? background.promise : n === 2 ? foreground.promise : "- next");
    handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
    await settle();
    assert.equal(reg.calls.length, 1);
    const compact = (signal) => handlers.session_before_compact(
      compactEvent(manager, { customInstructions: "keep:1 focus on state", signal }), context(manager, reg).ctx,
    );
    return { handlers, reg, background, foreground, compact };
  }

  for (const order of ["before", "during"]) {
    it(`counts the background write once when it finishes ${order} the focused request`, async () => {
      const { handlers, reg, background, foreground, compact } = await focusedWrite();
      const finishBackground = async () => {
        background.resolve({ ...assistant("- background"), usage: {
          ...usage(100, 10), cacheRead: 12, cacheWrite: 8, cacheWrite1h: 5, totalTokens: 130,
          cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10, totalFromProvider: true },
        } });
        await settle();
      };
      if (order === "before") await finishBackground();
      const pending = compact();
      await settle();
      assert.equal(reg.calls.length, 2);
      if (order === "during") await finishBackground();
      foreground.resolve({ ...assistant("- focused"), usage: {
        ...usage(100, 10), cacheRead: 3, cacheWrite: 7, cacheWrite1h: 1, totalTokens: 120,
        cost: { input: 5, output: 6, cacheRead: 7, cacheWrite: 8, total: 26, totalFromProvider: true },
      } });
      const { compaction } = await pending;
      const record = compaction.details.hybridMemory;
      assert.deepEqual([record.text, record.written.notAhead], ["- focused", "focus"]);
      assert.deepEqual(compaction.usage, {
        input: 200, output: 20, cacheRead: 15, cacheWrite: 15, cacheWrite1h: 6, totalTokens: 250,
        cost: { input: 6, output: 8, cacheRead: 10, cacheWrite: 12, total: 36, totalFromProvider: true },
      });
      handlers.session_compact();
      assert.deepEqual((await compact()).compaction.usage, usage(100, 10));
    });
  }

  it("returns the focused index without waiting and drops late usage after compaction", async () => {
    const { handlers, background, foreground, compact } = await focusedWrite();
    const pending = compact();
    foreground.resolve("- focused");
    await settle();
    const result = await Promise.race([pending, Promise.resolve(null)]);
    assert.equal(result?.compaction.details.hybridMemory.text, "- focused");
    assert.deepEqual(result.compaction.usage, usage(100, 10));
    handlers.session_compact();
    background.resolve("- late");
    await settle();
    assert.deepEqual((await compact()).compaction.usage, usage(100, 10));
  });

  it("does not carry a cancelled focus or its background usage to another branch", async () => {
    const { handlers, background, foreground, compact } = await focusedWrite();
    const controller = new AbortController();
    const pending = compact(controller.signal);
    await settle();
    background.resolve("- old");
    await settle();
    controller.abort();
    assert.deepEqual(await pending, { cancel: true });
    handlers.session_tree();
    foreground.resolve("- cancelled");
    await settle();
    const { manager } = session(6, "other");
    const reg = registry(() => "- new branch");
    const { compaction } = await handlers.session_before_compact(compactEvent(manager), context(manager, reg).ctx);
    assert.equal(compaction.details.hybridMemory.text, "- new branch");
    assert.deepEqual(compaction.usage, usage(100, 10));
  });

  it("writes at the compaction when the user gives it a focus", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    const { handlers } = load();
    handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
    await settle();
    const { compaction } = await handlers.session_before_compact(compactEvent(manager, { customInstructions: "the deployment" }), context(manager, reg).ctx);

    assert.equal(reg.calls.length, 2);
    assert.match(reg.calls[1].context.messages.at(-1).content, /keep focus on: the deployment/);
    assert.deepEqual([compaction.details.hybridMemory.written.ahead, compaction.details.hybridMemory.written.notAhead], [undefined, "focus"]);
  });

  it("retries a failed write once at the next turn, then leaves it to the compaction", async () => {
    const { manager } = session(4);
    const reg = registry(() => { throw new Error("503 Service Unavailable"); });
    const { handlers } = load();
    for (let turn = 0; turn < 3; turn++) {
      handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
      await settle();
      await settle();
    }
    // Only the live conversation is sent ahead of the compaction.
    assert.deepEqual(reg.calls.map((call) => call.live), [true, true]);

    const working = registry(() => "- recovered");
    const { compaction } = await handlers.session_before_compact(compactEvent(manager), context(manager, working).ctx);
    assert.deepEqual([compaction.details.hybridMemory.text, compaction.details.hybridMemory.written.notAhead], ["- recovered", "failed"]);
  });

  it("records that nothing was written ahead when the threshold arrived first", async () => {
    const { manager } = session(4);
    const { compaction } = await load().handlers.session_before_compact(compactEvent(manager), context(manager, registry(() => "- x")).ctx);
    assert.equal(compaction.details.hybridMemory.written.notAhead, "not-started");
  });

  it("starts over after a compaction", async () => {
    const { manager } = session(4);
    const reg = registry(() => "- x");
    const { handlers } = load();
    handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
    await settle();
    handlers.session_compact({ type: "session_compact" }, context(manager, reg).ctx);
    handlers.context_with_system({ messages: manager.buildSessionProjection().messages }, { sessionManager: manager });
    handlers.turn_end(turnEnd(), context(manager, reg, at(354_000)).ctx);
    await settle();
    assert.equal(reg.calls.length, 2);
  });
});

describe("message numbers", () => {
  const toolResult = (id, text) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 1 });
  const request = (handlers, manager, ctx) =>
    handlers.context_with_system({ type: "context_with_system", messages: manager.buildSessionProjection().messages }, ctx).messages;
  const number = (message) => (typeof message.content === "string" ? undefined : message.content.at(-1).text.match(/^\[#(\d+)\]$/)?.[1]);

  it("references assistant turns on the next user or tool result without changing the original messages", () => {
    const { manager } = session(2);
    manager.appendMessage(user("next question"));
    manager.appendMessage(assistant("calling a tool"));
    manager.appendMessage(toolResult("c", "output"));
    const { handlers } = load();
    const { ctx } = context(manager, registry(() => ""));

    const sent = request(handlers, manager, ctx);
    assert.deepEqual(sent.map(number), ["0", undefined, "2", undefined, "4", undefined, "6"]);
    assert.deepEqual(sent[4].content, [{ type: "text", text: "next question" }, { type: "text", text: "[preceding assistant: #3]" }, { type: "text", text: "[#4]" }]);
    assert.equal(sent[6].content.at(-2).text, "[preceding assistant: #5]");
    assert.deepEqual(sent[3], manager.buildSessionProjection().messages[3]);
    assert.ok(manager.getEntries().every((entry) => entry.type !== "message" || number(entry.message) === undefined));
  });

  it("keeps the number of a message whose content was edited", () => {
    const { manager } = session(1);
    manager.appendMessage(assistant("calling a tool"));
    const id = manager.appendMessage(toolResult("c", "long output"));
    manager.appendContextEdit(id, { content: [{ type: "text", text: "pruned" }] });
    const { handlers } = load();
    const sent = request(handlers, manager, context(manager, registry(() => "")).ctx);
    assert.deepEqual(sent.at(-1).content, [{ type: "text", text: "pruned" }, { type: "text", text: "[preceding assistant: #1, #2]" }, { type: "text", text: "[#3]" }]);
  });

  it("keeps ambiguous assistant turns distinct from a signed proposal with a known number", () => {
    const { manager } = session(0);
    const proposal = assistant("Title only");
    proposal.content[0].textSignature = "signed";
    manager.appendMessage({ ...assistant("first"), timestamp: -1 });
    manager.appendMessage({ ...assistant("second"), timestamp: -1 });
    manager.appendMessage(proposal);
    manager.appendMessage(user("yes"));
    const { handlers } = load();
    const sent = request(handlers, manager, context(manager, registry(() => "")).ctx);
    assert.deepEqual(sent[2].content, [{ type: "text", text: "Title only", textSignature: "signed" }]);
    assert.equal(sent[3].content.at(-2).text, "[preceding assistant: ?, ?, #2]");
    assert.equal(number(sent[3]), "3");
  });

  it("leaves two user messages with one timestamp unnumbered rather than guess", () => {
    const { manager } = session(1);
    manager.appendMessage({ role: "user", content: "same moment a", timestamp: 7 });
    manager.appendMessage({ role: "user", content: "same moment b", timestamp: 7 });
    const { handlers } = load();
    const sent = request(handlers, manager, context(manager, registry(() => "")).ctx);
    assert.deepEqual(sent.map(number), ["0", undefined, undefined, undefined]);
  });

  it("numbers a message whose text the user wrote as [#0], keeping that text", () => {
    const { manager } = session(1);
    manager.appendMessage(user("[#0]"));
    const { handlers } = load();
    const sent = request(handlers, manager, context(manager, registry(() => "")).ctx);
    assert.deepEqual(sent[2].content, [{ type: "text", text: "[#0]" }, { type: "text", text: "[preceding assistant: #1]" }, { type: "text", text: "[#2]" }]);
  });

  it("leaves a message unnumbered when the request holds another with its timestamp", () => {
    const { manager } = session(1);
    const { handlers } = load();
    const { ctx } = context(manager, registry(() => ""));
    const messages = manager.buildSessionProjection().messages;
    const copy = { ...messages[0], content: "added to this request only" };
    const sent = handlers.context_with_system({ type: "context_with_system", messages: [...messages, copy] }, ctx).messages;
    assert.deepEqual([sent[0].content, number(sent[2])], [messages[0].content, undefined]);
  });

  it("does not number a message saved with its number again", () => {
    const { manager } = session(1);
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "saved by 0.2.0" }, { type: "text", text: "[#2]" }], timestamp: 9 });
    const { handlers } = load();
    const sent = request(handlers, manager, context(manager, registry(() => "")).ctx);
    assert.deepEqual(sent[2].content, [{ type: "text", text: "saved by 0.2.0" }, { type: "text", text: "[preceding assistant: #1]" }, { type: "text", text: "[#2]" }]);
  });

  it("keeps numbers saved by 0.2.0 out of the summary", async () => {
    const { manager } = session(1);
    const { handlers } = load();
    const { ctx } = context(manager, registry(() => "- done"));
    for (let i = 0; i < 4; i++) {
      const at = manager.getEntries().length;
      manager.appendMessage({ role: "user", content: [{ type: "text", text: `numbered question ${i}` }, { type: "text", text: `[#${at}]` }], timestamp: 100 + i });
      manager.appendMessage(assistant(`numbered answer ${i}`));
    }
    const result = await handlers.session_before_compact(compactEvent(manager, { customInstructions: "keep:1" }), ctx);

    assert.match(result.compaction.summary, /numbered question 0/);
    assert.doesNotMatch(result.compaction.summary, /\[#\d+\]/);
  });
});

describe("state index in the summary", () => {
  const compactWith = async (handlers, manager, ctx, previousSummary) => {
    const preparation = { tokensBefore: 50_000, previousSummary, fileOps: fileOps(), settings: DEFAULT_COMPACTION_SETTINGS };
    const { compaction } = await handlers.session_before_compact(compactEvent(manager, { preparation }), ctx);
    manager.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore, compaction.details, true);
    return compaction;
  };

  it("ends the summary, so the session holds what the model reads, and the next summary does not carry it", async () => {
    const { manager } = session(4);
    const answers = ["- first index line", "- second index line"];
    const { handlers } = load();
    const { ctx } = context(manager, registry(() => answers.shift()));
    const first = await compactWith(handlers, manager, ctx);
    assert.match(first.summary, /\n\n\[State Index\]\n- first index line$/);
    assert.ok(manager.buildSessionProjection().messages.some((m) => m.role === "compactionSummary" && m.summary.endsWith("- first index line")));

    appendTurns(manager, 4, 4);
    const second = await compactWith(handlers, manager, ctx, first.summary);
    assert.match(second.summary, /\n\n\[State Index\]\n- second index line$/);
    assert.equal(second.summary.match(/\[State Index\]/g).length, 1);
    assert.doesNotMatch(second.summary, /first index line/);
  });

  it("keeps as many recent turns whatever the size of the previous index", async () => {
    const keptAfter = async (index) => {
      const { manager } = session(2);
      const { handlers } = load();
      const first = await compactWith(handlers, manager, context(manager, registry(() => index)).ctx);
      appendTurns(manager, 2, 12, `long ${"word ".repeat(400)}`);
      const chars = manager.buildSessionProjection().messages.reduce((sum, m) => sum + JSON.stringify(m.content ?? m.summary).length, 0);
      const preparation = { tokensBefore: Math.ceil(chars / 4), previousSummary: first.summary, fileOps: fileOps(), settings: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 8000 } };
      const { compaction } = await handlers.session_before_compact(compactEvent(manager, { preparation }), context(manager, registry(() => "- next")).ctx);
      return manager.getBranch().findIndex(({ id }) => id === compaction.firstKeptEntryId);
    };
    const long = Array.from({ length: 400 }, (_, i) => `- subject ${i} — ${"detail ".repeat(10)}(#0)`).join("\n");
    assert.equal(await keptAfter(long), await keptAfter("- short (#0)"));
  });

  it("carries the previous index into the summary when no writer is selected", async () => {
    const { manager } = session(4);
    const { handlers } = load();
    const first = await compactWith(handlers, manager, context(manager, registry(() => "- kept line")).ctx);
    appendTurns(manager, 4, 4);
    const second = await compactWith(handlers, manager, context(manager, registry(() => "- unused"), { model: undefined }).ctx, first.summary);
    assert.match(second.summary, /\n\n\[State Index\]\n- kept line$/);
    assert.equal(second.summary.match(/\[State Index\]/g).length, 1);
  });
});

describe("session start", () => {
  it("warns when pi-vcc is also installed", () => {
    const { manager } = session(1);
    const { handlers } = load({ commands: [{ name: "pi-vcc", source: "extension" }] });
    const { ctx, notes } = context(manager, registry(() => ""));
    handlers.session_start({}, ctx);
    assert.match(notes[0].message, /pi-vcc is also installed/);
  });

  it("does not mistake a prompt template named pi-vcc for the extension", () => {
    const { manager } = session(1);
    const { handlers } = load({ commands: [{ name: "pi-vcc", source: "prompt" }] });
    const { ctx, notes } = context(manager, registry(() => ""));
    handlers.session_start({}, ctx);
    assert.equal(notes.length, 0);
  });

  it("says nothing when the setup is fine", () => {
    const { manager } = session(1);
    const { handlers } = load();
    const { ctx, notes } = context(manager, registry(() => ""));
    handlers.session_start({}, ctx);
    assert.equal(notes.length, 0);
  });
});

describe("fork", () => {
  // A persisted session whose file has an abandoned branch before the messages the compaction cites.
  function branchedSession(dir) {
    const manager = SessionManager.create(dir, dir);
    const root = manager.appendMessage(user("start the zebracorn work"));
    manager.appendMessage(assistant("first attempt"));
    manager.appendMessage(user("abandoned question"));
    manager.appendMessage(assistant("abandoned answer"));
    manager.branch(root);
    appendTurns(manager, 1, 4, "kept");
    return { manager };
  }

  async function compactWithState(handlers, manager) {
    const { ctx } = context(manager, registry(() => "- kept 1 — decided (#5)"));
    const { compaction } = await handlers.session_before_compact(compactEvent(manager, { customInstructions: "keep:1" }), ctx);
    manager.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore, compaction.details, true);
    return compaction;
  }

  async function fork(loaded, manager) {
    const previousSessionFile = manager.getSessionFile();
    manager.createBranchedSession(manager.getLeafId());
    const { ctx } = context(manager, registry(() => "- x"));
    loaded.appended.length = 0;
    loaded.handlers.session_start({ type: "session_start", reason: "fork", previousSessionFile }, ctx);
    for (const { type, data } of loaded.appended) manager.appendCustomEntry(type, data);
    return ctx;
  }

  it("keeps message numbers across a fork, so copied #N refs still point at the same messages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vcc-hybrid-test-"));
    try {
      const { manager } = branchedSession(dir);
      const loaded = load();
      const compaction = await compactWithState(loaded.handlers, manager);
      const cited = "kept 1 answer about subject1";
      assert.match(compaction.summary, new RegExp(`${cited} \\(#5\\)`));

      const ctx = await fork(loaded, manager);
      const result = await loaded.tools.vcc_hybrid_recall.execute("call", { expand: [5] }, undefined, undefined, ctx);
      assert.match(result.content[0].text, new RegExp(cited));
      const sent = loaded.handlers.context_with_system({ type: "context_with_system", messages: manager.buildSessionProjection().messages }, ctx).messages;
      const question = sent.find((m) => m.role === "user" && m.content[0]?.text === "kept 4 question about subject4");
      assert.equal(question.content.at(-1).text, "[#10]");

      manager.appendMessage(user("after the fork"));
      manager.appendMessage(assistant("noted"));
      manager.appendMessage(user("next"));
      const after = await loaded.tools.vcc_hybrid_recall.execute("call", { query: "after the fork" }, undefined, undefined, ctx);
      assert.match(after.content[0].text, /#1[2-9]\b/, after.content[0].text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records nothing when the fork keeps the numbering", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vcc-hybrid-test-"));
    try {
      const manager = SessionManager.create(dir, dir);
      appendTurns(manager, 0, 4);
      const loaded = load();
      await compactWithState(loaded.handlers, manager);
      await fork(loaded, manager);
      assert.equal(manager.getEntries().filter((e) => e.type === "custom").length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("commands and tool", () => {
  it("registers the recall tool and the /vcc-hybrid command", () => {
    const { tools, commands } = load();
    assert.deepEqual(Object.keys(tools), ["vcc_hybrid_recall"]);
    assert.deepEqual(Object.keys(commands), ["vcc-hybrid"]);
    assert.deepEqual(commands["vcc-hybrid"].getArgumentCompletions("st").map((i) => i.value), ["state"]);
  });

  it("shows the current state index", async () => {
    const { manager } = session(4);
    const loaded = load();
    const { ctx } = context(manager, registry(() => "- latest"));
    const { compaction } = await loaded.handlers.session_before_compact(compactEvent(manager), ctx);
    manager.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore, compaction.details, true);
    await loaded.commands["vcc-hybrid"].handler("state", ctx);
    assert.deepEqual(loaded.appended, [{ type: "vcc-hybrid-state-view", data: compaction.details.hybridMemory }]);
  });

  it("leaves its own earlier calls out of search, including pi-vcc's vcc_recall", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vcc-hybrid-test-"));
    try {
      const manager = SessionManager.create(dir, dir);
      manager.appendMessage(user("we chose the zebracorn cache"));
      manager.appendMessage(assistant("noted"));
      for (const name of ["vcc_recall", "vcc_hybrid_recall"]) {
        manager.appendMessage({ ...assistant(""), content: [{ type: "toolCall", id: name, name, arguments: { query: "zebracorn" } }], stopReason: "toolUse" });
        manager.appendMessage({ role: "toolResult", toolCallId: name, toolName: name, content: [{ type: "text", text: '1 matches for "zebracorn"' }], isError: false, timestamp: 1 });
      }
      manager.appendMessage(user("what cache did we choose?"));
      manager.appendMessage(assistant("checking"));
      const { tools } = load();
      const result = await tools.vcc_hybrid_recall.execute("call", { query: "zebracorn" }, undefined, undefined, { sessionManager: manager });
      const hits = [...result.content[0].text.matchAll(/^\[?#(\d+)/gm)].map((m) => Number(m[1]));
      assert.deepEqual(hits, [0], result.content[0].text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps !! command output out of recall, as Pi keeps it out of the model context", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vcc-hybrid-test-"));
    try {
      const manager = SessionManager.create(dir, dir);
      manager.appendMessage(user("hello"));
      manager.appendMessage(assistant("hi"));
      for (const excludeFromContext of [true, false]) {
        const output = excludeFromContext ? "hidden-output" : "visible-output";
        manager.appendMessage({ role: "bashExecution", command: `echo ${output}`, output, exitCode: 0, cancelled: false, truncated: false, excludeFromContext, timestamp: 1 });
      }
      manager.appendMessage(assistant("after"));
      manager.appendMessage(user("next"));
      manager.appendMessage(assistant("checking"));
      const { tools } = load();
      const recall = async (params) =>
        (await tools.vcc_hybrid_recall.execute("call", params, undefined, undefined, { sessionManager: manager })).content[0].text;

      for (const params of [{ query: "hidden-output" }, { query: "hidden-output", scope: "all" }, { range: [0, 10] }, { expand: [2] }, {}]) {
        const text = await recall(params);
        assert.doesNotMatch(text, /echo hidden-output|#2\b/, `${JSON.stringify(params)}\n${text}`);
      }
      assert.match(await recall({ query: "hidden-output" }), /^No /);
      assert.match(await recall({ query: "visible-output" }), /#3[\s\S]*visible-output/);
      assert.match(await recall({ range: [0, 10] }), /#4[\s\S]*after/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("explains usage for an unknown subcommand", async () => {
    const { manager } = session(1);
    const loaded = load();
    const { ctx, notes } = context(manager, registry(() => ""));
    await loaded.commands["vcc-hybrid"].handler("nope", ctx);
    assert.match(notes[0].message, /Usage: \/vcc-hybrid state \| recall <query>/);
  });
});
