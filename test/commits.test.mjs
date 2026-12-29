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

  it("gives each commit in a failed call its own line, also when one subject starts another", () => {
    const both = "git commit -m 'add orders' && git commit -m 'add' && git push";
    assert.deepEqual(commitsOf(
      calls(call("a", both)),
      result("a", "[main def4567] add orders\n[main 0123abc] add\n\nCommand exited with code 1", true),
    ), ["- def4567: add orders", "- 0123abc: add"]);
    assert.deepEqual(commitsOf(
      calls(call("a", both)),
      result("a", "[main def4567] add orders\nnothing to commit, working tree clean\n\nCommand exited with code 1", true),
    ), ["- def4567: add orders"]);
  });

  it("recognizes a wrapped subject, which git prints on one line", () => {
    for (const quoted of ["'add orders\nand invoices'", "$'add orders\\nand invoices'"]) {
      assert.deepEqual(commitsOf(
        calls(call("a", `git commit -m ${quoted} && git push`)),
        result("a", "[main def4567] add orders and invoices\n\nCommand exited with code 1", true),
      ), ["- def4567: add orders"], quoted);
    }
  });

  it("does not take a hash alone, or an older commit that starts alike, for a commit in a failed call", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", "git log -1 --format=%h; git commit -qm 'add orders' && git rev-parse --short HEAD")),
      result("a", "abc0123\n\nCommand exited with code 1", true),
    ), []);
    assert.deepEqual(commitsOf(
      calls(call("a", "git log -1 --oneline; git commit -m 'add\ninvoices'")),
      result("a", "abc0123 add orders\nnothing to commit, working tree clean\n\nCommand exited with code 1", true),
    ), []);
  });

  it("keeps a commit whose hash is longer than the summary shows", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", `${commit} && git push`)),
      result("a", "[main b9e8bba7d07f35] add orders\n\nCommand exited with code 1", true),
    ), ["- add orders"]);
  });

  it("pairs calls that share an id with their results in order", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", "git rev-parse --short HEAD"), call("a", commit)),
      result("a", "abc0123"),
      result("a", "[main def4567] add orders"),
    ), ["- def4567: add orders"]);
    assert.deepEqual(commitsOf(
      calls(call("a", commit), call("a", "git rev-parse --short HEAD~1")),
      result("a", "[main def4567] add orders"),
      result("a", "abc0123"),
    ), ["- def4567: add orders"]);
  });

  it("leaves out a commit in an aborted message, whose calls Pi does not run", () => {
    assert.deepEqual(commitsOf({ ...calls(call("a", commit)), stopReason: "aborted" }), []);
  });

  it("does not give a failed commit the line of another that starts alike", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", "git commit -m 'add\norders'; git commit -m 'add invoices' && git push")),
      result("a", "nothing to commit\n[main def4567] add invoices\n\nCommand exited with code 1", true),
    ), ["- def4567: add invoices"]);
  });

  it("reads a subject that starts with a parenthesis and a branch name with a bracket", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", "git commit -qm '(cli) add' && git log --oneline -1 && git push")),
      result("a", "def4567 (cli) add\n\nCommand exited with code 1", true),
    ), ["- def4567: (cli) add"]);
    assert.deepEqual(commitsOf(
      calls(call("a", `${commit} && git push`)),
      result("a", "[bug]fix def4567] add orders\n\nCommand exited with code 1", true),
    ), ["- def4567: add orders"]);
  });

  it("does not take a longer subject for a commit that failed", () => {
    for (const older of ['abc1234 add "typo"', "abc1234 (cli) add"]) {
      assert.deepEqual(commitsOf(
        calls(call("a", "git log -1 --oneline; git commit -m 'add'")),
        result("a", `${older}\nnothing to commit`, true),
      ), []);
    }
    assert.deepEqual(commitsOf(
      calls(call("a", "git commit -m 'add'; git commit -m 'add \"orders\"' && git push")),
      result("a", 'nothing to commit\n[main def4567] add "orders"\nfailed to push', true),
    ), ['- def4567: add "orders"']);
  });

  it("takes the commit's own line over a log of older commits", () => {
    for (const older of ["add", "add orders"]) {
      assert.deepEqual(commitsOf(
        calls(call("a", `git log -1 --oneline; ${commit}`)),
        result("a", `abc1234 ${older}\n[main def4567] add orders`),
      ), ["- def4567: add orders"]);
    }
    assert.deepEqual(commitsOf(
      calls(call("a", "git log -1 --oneline; git commit -qm 'add orders'")),
      result("a", "abc1234 add"),
    ), ["- add orders"]);
  });

  it("reads the log line after a quiet commit", () => {
    assert.deepEqual(commitsOf(calls(call("a", "git commit -qm '(cli) add' && git log -1 --oneline")), result("a", "def4567 (cli) add")), ["- def4567: (cli) add"]);
    assert.deepEqual(commitsOf(calls(call("a", "git commit -qm 'add\norders' && git log -1 --oneline")), result("a", "def4567 add orders")), ["- def4567: add"]);
    assert.deepEqual(commitsOf(calls(call("a", "git commit -qm 'add orders' && git log -1 --oneline | cut -c1-11")), result("a", "def4567 add")), ["- def4567: add orders"]);
  });

  it("takes a pushed range, not one a merge, diff or fetch printed", () => {
    const quiet = (output) => commitsOf(calls(call("a", "git commit -qm 'add orders' && git push")), result("a", output));
    for (const other of ["Updating 9ad3ffb..16054d1\nFast-forward", "index c190e8c..b3e5d98 100644", "   9ad3ffb..16054d1  main       -> origin/main"]) {
      assert.deepEqual(quiet(`${other}\n   9ad3ffb..ee70492  feat/x -> feat/x`), ["- ee70492: add orders"]);
      assert.deepEqual(quiet(other), ["- add orders"]);
    }
    assert.deepEqual(quiet(" + 9ad3ffb...ee70492 topic -> topic (forced update)"), ["- ee70492: add orders"]);
  });

  it("skips a local branch's name when the command asks for refs", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", "git commit -qm 'add orders' && git log -1 --oneline --decorate feature/orders && git push")),
      result("a", "def4567 (feature/orders) add orders\nfailed to push", true),
    ), ["- def4567: add orders"]);
  });

  it("reads the short hash next to a full one, and a log cut by head", () => {
    const quiet = (log, output) => commitsOf(calls(call("a", `git commit -qm 'add orders' && ${log}`)), result("a", output));
    const full = "ee70492496099293e7a4dd0324cac613907cd028";
    assert.deepEqual(quiet("git log -1 --format='%H %s' && git log -1 --oneline", `${full} add orders\nee70492 add orders`), ["- ee70492: add orders"]);
    assert.deepEqual(quiet("git log -1 --oneline | head -c 11", "ee70492 add"), ["- ee70492: add orders"]);
  });

  it("does not substitute an earlier short hash when the subject matches a full hash", () => {
    const command = "git rev-parse --short HEAD; git commit -qm 'add orders' && git log -1 --format='%H %s'";
    assert.deepEqual(commitsOf(
      calls(call("a", command)),
      result("a", "abc1234\nee70492496099293e7a4dd0324cac613907cd028 add orders"),
    ), ["- add orders"]);
  });

  it("requires a marked prefix of at least 40 characters for a truncated subject in a failed call", () => {
    const subject = "add orders and invoices to the monthly CSV export";
    const failed = (shown) => commitsOf(
      calls(call("a", `git commit -qm '${subject}' && git log -1 --oneline && git push`)),
      result("a", `${shown}\nerror: failed to push some refs`, true),
    );
    assert.deepEqual(failed("def4567 add orders and invoices to the monthly CSV..."), [`- def4567: ${subject}`]);
    assert.deepEqual(failed(`def4567 ${subject.slice(0, 40)}…`), [`- def4567: ${subject}`]);
    assert.deepEqual(failed("abc1234 add orders..."), []);
    assert.deepEqual(failed(`abc1234 ${subject.slice(0, 40)}`), []);
    assert.deepEqual(failed("abc1234 add orders and invoices to the monthly PDF..."), []);
  });

  it("rejects a marked 39-character prefix in a failed call", () => {
    const subject = "add orders and invoices to the weekly CSV export";
    assert.deepEqual(commitsOf(
      calls(call("a", `git commit -qm '${subject}' && git log -1 --oneline && git push`)),
      result("a", `abc1234 ${subject.slice(0, 39)}...\nerror: failed to push some refs`, true),
    ), []);
  });

  it("keeps only the commits a failed call made", () => {
    assert.deepEqual(commitsOf(
      calls(call("a", `${commit} && git commit -m 'add invoices'`)),
      result("a", "[main def4567] add orders\n 1 file changed\nnothing to commit, working tree clean\n\nCommand exited with code 1", true),
    ), ["- def4567: add orders"]);
  });
});
