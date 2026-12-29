import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { assistant, jiti, user } from "./helpers.mjs";

const { registerRecallTool } = await jiti.import("../extension/vcc/tools/recall.ts");
const { buildGlobalIndexById, findInheritedRefs, INHERITED_REFS_TYPE } = await jiti.import("../extension/vcc/core/global-indices.ts");
const { compile } = await jiti.import("../extension/vcc/core/summarize.ts");

let tool;
registerRecallTool({ registerTool: (definition) => { tool = definition; } });

const script = (id, code, calls) => [
  { ...assistant(""), content: [{ type: "toolCall", id, name: "codemode", arguments: { code } }], stopReason: "toolUse" },
  {
    role: "toolResult", toolCallId: id, toolName: "codemode", isError: false, content: [{ type: "text", text: "saved" }], timestamp: 1,
    nestedCalls: { complete: true, calls: calls.map(([name, args, status = "ok"], i) => ({ id: `${id}/${i}`, name, arguments: args, status })) },
  },
];

async function withSession(run) {
  const dir = mkdtempSync(join(tmpdir(), "vcc-hybrid-test-"));
  try {
    const manager = SessionManager.create(dir, dir);
    const recall = async (params) => (await tool.execute("call", params, undefined, undefined, { sessionManager: manager })).content[0].text;
    await run(manager, recall);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("recall", () => {
  it("finds Korean text worded differently from the query", () => withSession(async (manager, recall) => {
    manager.appendMessage(user("요약에서 실패한 커밋을 빼자"));
    manager.appendMessage(assistant("알겠습니다"));
    manager.appendMessage(user("next"));
    manager.appendMessage(assistant("ok"));
    assert.match(await recall({ query: "실패커밋" }), /#0 .*실패한 커밋을/s);
  }));

  it("shows what a script ran and the files it wrote", () => withSession(async (manager, recall) => {
    manager.appendMessage(user("write the notes"));
    for (const m of script("s", "await tools.write({})", [["write", { path: "notes/result.md", content: "3 pass" }]])) manager.appendMessage(m);
    manager.appendMessage(assistant("written"));
    assert.match(await recall({ expand: [2] }), /calls: write\(path=notes\/result\.md\)/);
    assert.match(await recall({ mode: "touched" }), /notes\/result\.md\s+#2/);
  }));

  it("reaches an extension's message through its neighbour without moving any number", () => withSession(async (manager, recall) => {
    const first = manager.appendMessage(user("start the job"));
    const second = manager.appendMessage(assistant("started"));
    manager.appendCustomMessageEntry("job-done", "the zebracorn job finished", true);
    const third = manager.appendMessage(user("next"));
    manager.appendMessage(assistant("ok"));
    const numbers = buildGlobalIndexById(manager.getEntries());
    assert.deepEqual([first, second, third].map((id) => numbers.get(id)), [0, 1, 2]);
    assert.match(await recall({ query: "zebracorn" }), /#1 .*\[?ext:job-done/s);
    assert.match(await recall({ expand: [1] }), /the zebracorn job finished/);
  }));

  it("reaches an extension's message after a `!!` command through the entry before the command", () => withSession(async (manager, recall) => {
    manager.appendMessage(user("start"));
    manager.appendMessage(assistant("started"));
    manager.appendMessage({ role: "bashExecution", command: "echo secret", output: "secret", exitCode: 0, cancelled: false, truncated: false, excludeFromContext: true, timestamp: 1 });
    manager.appendCustomMessageEntry("job-done", "the zebracorn job finished", true);
    const next = manager.appendMessage(user("next"));
    manager.appendMessage(assistant("ok"));
    assert.equal(buildGlobalIndexById(manager.getEntries()).get(next), 3);
    assert.match(await recall({ query: "zebracorn" }), /#1 .*ext:job-done/s);
    assert.match(await recall({ expand: [1] }), /the zebracorn job finished/);
  }));

  it("excludes view-only notices from search, range and expansion without moving references", () => withSession(async (manager, recall) => {
    const hidden = manager.appendCustomMessageEntry("panel", "zebracorn private start", true, { viewOnly: true });
    manager.appendMessage(user("start"));
    manager.appendMessage(assistant("working"));
    manager.appendCustomMessageEntry("panel", "zebracorn private result", false, { viewOnly: true });
    manager.appendCustomMessageEntry("panel", "zebracorn published", false, { viewOnly: false });
    const next = manager.appendMessage(user("next"));
    manager.appendMessage(assistant("ok"));
    const refs = buildGlobalIndexById(manager.getEntries());
    assert.equal(refs.has(hidden), false);
    assert.equal(refs.get(next), 2);
    for (const scope of ["lineage", "all"]) {
      for (const request of [{ query: "zebracorn" }, { range: [0, 2] }, { expand: [0, 1] }]) {
        const output = await recall({ ...request, scope });
        assert.match(output, /zebracorn published/);
        assert.doesNotMatch(output, /private/);
      }
    }
  }));

  it("leaves its own command output out, under both names", () => withSession(async (manager, recall) => {
    manager.appendMessage(user("start"));
    manager.appendMessage(assistant("started"));
    for (const type of ["vcc-hybrid-recall", "vcc-recall"]) manager.appendCustomMessageEntry(type, "earlier zebracorn result", true);
    manager.appendMessage(user("next"));
    manager.appendMessage(assistant("ok"));
    assert.doesNotMatch(await recall({ query: "zebracorn" }), /earlier zebracorn result/);
  }));

  it("keeps an extension's message with its neighbour's inherited number after a fork", () => {
    const manager = SessionManager.inMemory("/tmp");
    const kept = manager.appendMessage(user("kept"));
    const note = manager.appendCustomMessageEntry("job-done", "finished", true);
    const later = manager.appendMessage(user("later"));
    manager.appendCustomEntry(INHERITED_REFS_TYPE, { refs: { [kept]: 7, [later]: 9 }, next: 12 });
    const added = manager.appendMessage(user("after the fork"));
    assert.ok(findInheritedRefs(manager.getEntries()));
    const numbers = buildGlobalIndexById(manager.getEntries());
    assert.deepEqual([kept, note, later, added].map((id) => numbers.get(id)), [7, 7, 9, 12]);
  });
});

describe("summary of scripts", () => {
  it("names the calls on the script's line and counts their files and commits", () => {
    const summary = compile({
      messages: [user("commit it"), ...script("s", "run()", [
        ["edit", { path: "a.ts" }], ["edit", { path: "b.ts" }, "unfinished"], ["bash", { command: "git commit -m 'add orders'" }], ["bash", { command: "git commit -m 'add invoices'" }, "unfinished"], ["bash", { command: "git rev-parse --short HEAD~1" }],
      ])],
    });
    assert.match(summary, /\* codemode: edit "a\.ts"/);
    assert.match(summary, /- Modified: a\.ts\n/);
    assert.match(summary, /\[Commits\]\n- add orders\n/);
  });

  it("reads each commit's hash from JSON the script printed", () => {
    const commit = (subject) => ["bash", { command: `git commit -qm '${subject}' && git log -1 --oneline` }];
    const [ran, answer] = script("s", "run()", [commit("add orders"), commit("add invoices")]);
    const printed = ["abc1234 add orders", "def4567 add invoices"];
    for (const text of [JSON.stringify(printed), JSON.stringify(printed, null, 2)]) {
      const summary = compile({ messages: [user("commit it"), ran, { ...answer, content: [{ type: "text", text }] }] });
      assert.match(summary, /\[Commits\]\n- abc1234: add orders\n- def4567: add invoices\n/);
    }
  });

  it("does not list a commit that is only text in a heredoc", () => {
    const command = "cat > notes.md <<EOF\nthen run: git commit -m \"Docs\"\nEOF";
    const summary = compile({ messages: [user("write notes"), { ...assistant(""), content: [{ type: "toolCall", id: "a", name: "bash", arguments: { command } }] }] });
    assert.doesNotMatch(summary, /\[Commits\]/);
  });
});
