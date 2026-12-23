import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jiti, user } from "./helpers.mjs";

const { compile } = await jiti.import("../extension/vcc/core/summarize.ts");

const call = (id, command) => ({ type: "toolCall", id, name: "bash", arguments: { command } });
const calls = (...content) => ({ role: "assistant", content });
const result = (toolCallId, text, isError = false) => ({
  role: "toolResult", toolCallId, toolName: "bash", isError, content: [{ type: "text", text }],
});
const commit = "git commit -m 'add orders'";
const commitsOf = (...messages) =>
  compile({ messages: [user("commit the orders work"), ...messages] }).match(/\[Commits\]\n((?:- .*\n?)*)/)?.[1].trim().split("\n") ?? [];

describe("[Commits]", () => {
  it("takes the hash from the commit's own result, not from another call in the message", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", "git rev-parse --short HEAD"), call("b", commit)),
      result("a", "abc0123"),
      result("b", "[main def4567] add orders"),
    ), ["- def4567: add orders"]);
  });

  it("finds the commit's result behind other calls, in any order", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", commit), call("b", "ls"), call("c", "git rev-parse --short HEAD~1")),
      result("c", "abc0123"),
      result("b", "src"),
      result("a", "[main def4567] add orders"),
    ), ["- def4567: add orders"]);
  });

  it("pairs a reused call id with the result that follows its own message", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", commit)),
      calls(call("a", "git rev-parse --short HEAD")),
      result("a", "abc0123"),
    ), ["- add orders"]);
  });

  it("leaves out a commit whose call failed", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", commit)),
      result("a", "fatal: not a git repository (or any of the parent directories): .git\n\nCommand exited with code 128", true),
    ), []);
  });

  it("does not take a hash in a failed call's output for a commit", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", `git log --oneline -1; ${commit}`)),
      result("a", "abc0123 set up the project\nnothing to commit, working tree clean\n\nCommand exited with code 1", true),
    ), []);
  });

  it("keeps a commit that was made before a later command in the call failed", () => {
    for (const branch of ["main", "main (root-commit)", "detached HEAD"]) {
      assert.deepEqual(commitsOf(
        calls(call("a", `${commit} && git push`)),
        result("a", `[${branch} def4567] add orders\n 1 file changed\nerror: failed to push some refs\n\nCommand exited with code 1`, true),
      ), ["- def4567: add orders"], branch);
    }
  });

  it("keeps a quiet commit that a later git log in the failed call shows", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", "git commit -qm 'add orders' && git log --oneline -2; git status --short | grep -v '^ M'")),
      result("a", "def4567 (HEAD -> main) add orders\nabc0123 set up the project\n\nCommand exited with code 1", true),
    ), ["- def4567: add orders"]);
  });

  it("keeps only the commits a failed call made", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", `${commit} && git commit -m 'add invoices'`)),
      result("a", "[main def4567] add orders\n 1 file changed\nnothing to commit, working tree clean\n\nCommand exited with code 1", true),
    ), ["- def4567: add orders"]);
  });
});
