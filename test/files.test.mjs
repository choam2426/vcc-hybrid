import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_COMPACTION_SETTINGS, SessionManager } from "@earendil-works/pi-coding-agent";
import { assistant, jiti, user } from "./helpers.mjs";

const { compile } = await jiti.import("../extension/vcc/core/summarize.ts");
const { vccCompact } = await jiti.import("../extension/vcc/compact.ts");
const piCompaction = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "core/compaction");
const { prepareCompaction } = await import(pathToFileURL(join(piCompaction, "compaction.js")).href);
const { computeFileLists } = await import(pathToFileURL(join(piCompaction, "utils.js")).href);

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

describe("[Files And Changes] from calls without a clear result", () => {
  it("pairs calls that share an id with their results in order", () => {
    const messages = [
      user("change both"),
      calls(call("a", "edit", "/app/x.ts"), call("a", "edit", "/app/y.ts")), result("a", "edit", true), result("a", "edit"),
    ];
    assert.deepEqual(filesOf(compile({ messages })), ["- Modified: /app/y.ts"]);
  });

  it("leaves out calls of an aborted message, which Pi does not run", () => {
    const messages = [user("change it"), { ...calls(call("a", "edit", "/app/x.ts")), stopReason: "aborted" }];
    assert.deepEqual(filesOf(compile({ messages })), []);
  });
});

describe("[Files And Changes] with the file lists Pi prepares", () => {
  const nested = (id, name, path, status) => [
    calls({ type: "toolCall", id, name: "codemode", arguments: { code: "" } }),
    result(id, "codemode", false, { nestedCalls: { calls: [{ id: "n", name, arguments: { path }, status }], complete: true } }),
  ];
  const append = (manager, ...messages) => messages.map((m) => manager.appendMessage(m));
  const prepare = (manager, keepRecentTokens) =>
    prepareCompaction(manager.getBranch(), { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens });
  const compactWith = (manager, preparation) => {
    const compacted = vccCompact(
      { preparation, branchEntries: manager.getBranch(), reason: "manual", willRetry: false },
      manager,
      { keepUserTurns: 1, keepUserTurnsExplicit: true },
    );
    assert.equal(compacted.ok, true);
    return filesOf(compacted.compaction.summary);
  };

  it("keeps a file written before an earlier Pi compaction when a later edit fails", () => {
    for (const change of [[calls(call("w", "write", "/app/x.ts")), result("w", "write")], nested("w", "write", "/app/x.ts", "ok")]) {
      const manager = SessionManager.inMemory("/tmp");
      append(manager, user("write it"), ...change, assistant("written"));
      const [kept] = append(manager, user("go on"), assistant("ok"));
      const { readFiles, modifiedFiles } = computeFileLists(prepare(manager, 1).fileOps);
      assert.deepEqual(modifiedFiles, ["/app/x.ts"]);
      manager.appendCompaction("earlier summary", kept, 1000, { readFiles, modifiedFiles }, false);
      append(manager, user("edit it"), calls(call("e", "edit", "/app/x.ts")), result("e", "edit", true), assistant("failed"), user("next"), assistant("ok"));

      const preparation = prepare(manager, 1);
      assert.deepEqual([[...preparation.fileOps.written], [...preparation.fileOps.edited]], [[], ["/app/x.ts"]]);
      assert.deepEqual(compactWith(manager, preparation), ["- Modified: /app/x.ts"]);
    }
  });

  it("lists what a script changed and read past the point where Pi would cut", () => {
    const manager = SessionManager.inMemory("/tmp");
    append(manager,
      user("edit it"), calls(call("e", "edit", "/app/x.ts")), result("e", "edit", true), assistant(`failed ${"word ".repeat(2000)}`),
      user("write it"), ...nested("w", "write", "/app/x.ts", "ok"), ...nested("r", "read", "/app/y.ts", "ok"), ...nested("f", "edit", "/app/z.ts", "error"),
      assistant("written"), user("next"), assistant("ok"));
    const preparation = prepare(manager, 1000);
    assert.deepEqual([[...preparation.fileOps.edited], [...preparation.fileOps.written]], [["/app/x.ts"], []]);
    assert.deepEqual(compactWith(manager, preparation), ["- Modified: x.ts", "- Read: y.ts"]);
  });

  it("does not take a call that was still running in a script for a success", () => {
    const manager = SessionManager.inMemory("/tmp");
    append(manager, user("edit it"), ...nested("u", "edit", "/app/x.ts", "unfinished"), calls(call("e", "edit", "/app/x.ts")), result("e", "edit", true),
      assistant("failed"), user("next"), assistant("ok"));
    assert.deepEqual(compactWith(manager, prepare(manager, 1)), []);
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

  it("leaves out files only unfinished calls of a script name", () => {
    for (const name of ["read", "write", "edit"]) {
      const script = result("u", "codemode", true, {
        nestedCalls: { calls: [{ id: "n", name, arguments: { path: "/app/x.ts" }, status: "unfinished" }], complete: false },
      });
      assert.deepEqual(compactFiles(
        [calls({ type: "toolCall", id: "u", name: "codemode", arguments: { code: "" } }), script],
        { [{ read: "read", write: "written", edit: "edited" }[name]]: ["/app/x.ts"] },
      ), []);
    }
  });

  it("keeps a file as read when Pi lists it only as edited and the edit failed", () => {
    assert.deepEqual(compactFiles(
      [calls(call("a", "read", "/app/config.ts"), call("b", "edit", "/app/config.ts")), result("a", "read"), result("b", "edit", true)],
      { edited: ["/app/config.ts"] },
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
