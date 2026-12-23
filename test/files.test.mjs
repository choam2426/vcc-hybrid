import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_COMPACTION_SETTINGS, SessionManager } from "@earendil-works/pi-coding-agent";
import { assistant, jiti, user } from "./helpers.mjs";

const { compile } = await jiti.import("../extension/vcc/core/summarize.ts");
const { vccCompact } = await jiti.import("../extension/vcc/compact.ts");

const call = (id, name, path) => ({ type: "toolCall", id, name, arguments: { path } });
const calls = (...content) => ({ ...assistant(""), content, stopReason: "toolUse" });
const result = (toolCallId, toolName, isError = false, extra = {}) => ({
  role: "toolResult", toolCallId, toolName, isError, content: [{ type: "text", text: isError ? "failed" : "done" }], timestamp: 1, ...extra,
});
const filesOf = (summary) =>
  summary.match(/\[Files And Changes\]\n((?:- .*\n?)*)/)?.[1].trim().split("\n") ?? [];

describe("[Files And Changes]", () => {
  it("leaves out files whose edit, write or read failed", () => {
    for (const name of ["edit", "write", "read"]) {
      const messages = [user("change config.ts"), calls(call("a", name, "/app/config.ts")), result("a", name, true)];
      assert.deepEqual(filesOf(compile({ messages })), [], name);
    }
  });

  it("lists a file once a retry succeeds", () => {
    const messages = [
      user("change config.ts"),
      calls(call("a", "edit", "/app/config.ts")), result("a", "edit", true),
      calls(call("b", "edit", "/app/config.ts")), result("b", "edit"),
    ];
    assert.deepEqual(filesOf(compile({ messages })), ["- Modified: /app/config.ts"]);
  });
});

describe("[Files And Changes] in a compaction", () => {
  /** Compacts `messages` with the paths Pi collects from every call, failed or not. */
  const compactFiles = (messages, { read = [], written = [], edited = [] }) => {
    const manager = SessionManager.inMemory("/tmp");
    for (const message of [user("change the files"), ...messages, assistant("done"), user("next"), assistant("ok")]) manager.appendMessage(message);
    const compacted = vccCompact({
      preparation: {
        tokensBefore: 50_000,
        previousSummary: undefined,
        fileOps: { read: new Set(read), written: new Set(written), edited: new Set(edited) },
        settings: DEFAULT_COMPACTION_SETTINGS,
      },
      branchEntries: manager.getBranch(),
      reason: "manual",
      willRetry: false,
    }, manager, { keepUserTurns: 1, keepUserTurnsExplicit: true });
    assert.equal(compacted.ok, true);
    return filesOf(compacted.compaction.summary);
  };

  it("leaves out a path Pi collected from a failed call", () => {
    assert.deepEqual(compactFiles(
      [calls(call("a", "edit", "/app/config.ts")), result("a", "edit", true)],
      { edited: ["/app/config.ts"] },
    ), []);
  });

  it("keeps a file as read when only its edit failed", () => {
    assert.deepEqual(compactFiles(
      [calls(call("a", "read", "/app/config.ts"), call("b", "edit", "/app/config.ts")), result("a", "read"), result("b", "edit", true)],
      { read: ["/app/config.ts"], edited: ["/app/config.ts"] },
    ), ["- Read: /app/config.ts"]);
  });

  it("keeps a file changed by one call when another call on it failed", () => {
    assert.deepEqual(compactFiles(
      [calls(call("a", "write", "/app/config.ts")), result("a", "write"), calls(call("b", "edit", "/app/config.ts")), result("b", "edit", true)],
      { written: ["/app/config.ts"], edited: ["/app/config.ts"] },
    ), ["- Modified: config.ts"]);
  });

  it("goes by the status of calls made from a script, not by the script's own", () => {
    const nested = (name, path, status) => ({ id: path, name, arguments: { path }, status });
    const script = result("a", "codemode", true, {
      nestedCalls: { calls: [nested("edit", "/app/ok.ts", "ok"), nested("edit", "/app/missing.ts", "error")], complete: true },
    });
    assert.deepEqual(compactFiles(
      [calls({ type: "toolCall", id: "a", name: "codemode", arguments: { code: "" } }), script],
      { edited: ["/app/ok.ts", "/app/missing.ts"] },
    ), ["- Modified: /app/ok.ts"]);
  });

  it("keeps paths from an earlier Pi compaction that no call in the branch accounts for", () => {
    assert.deepEqual(compactFiles([], { edited: ["/app/earlier.ts"] }), ["- Modified: /app/earlier.ts"]);
  });
});
