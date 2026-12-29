import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assistant, jiti, session, user } from "./helpers.mjs";

const { buildOwnCut, keepUncovered } = await jiti.import("../extension/vcc/compact.ts");

it("does not cut a prefix consisting only of a view-only notice", () => {
  const { manager } = session(0);
  manager.appendCustomMessageEntry("panel", "not for the model", true, { viewOnly: true });
  manager.appendMessage(user("first"));
  manager.appendMessage(assistant("ok"));
  assert.equal(buildOwnCut(manager.getBranch(), 1).compactAll, true);
});

describe("keepUncovered", () => {
  it("moves the cut back to the first entry the index has not read", () => {
    const { manager, ids } = session(4);
    const branch = manager.getBranch();
    const cut = buildOwnCut(branch, 1);
    assert.equal(cut.firstKeptEntryId, ids[6]);

    const moved = keepUncovered(branch, cut, ids[2]);
    assert.deepEqual([moved.firstKeptEntryId, moved.messages.length, moved.keptUserTurns, moved.budgetCut], [ids[2], 2, 3, "uncovered"]);
  });

  it("keeps all of it, however large", () => {
    const { manager, ids } = session(2);
    const big = manager.appendMessage(user(`big ${"word ".repeat(200_000)}`));
    manager.appendMessage(assistant("answer"));
    manager.appendMessage(user("last"));
    manager.appendMessage(assistant("answer"));
    const branch = manager.getBranch();

    assert.equal(keepUncovered(branch, buildOwnCut(branch, 1), big).firstKeptEntryId, big);
    assert.equal(ids.length, 4);
  });

  it("leaves a cut that already keeps those entries", () => {
    const { manager, ids } = session(4);
    const branch = manager.getBranch();
    const cut = buildOwnCut(branch, 3);
    assert.equal(keepUncovered(branch, cut, ids[6]), cut);
    assert.equal(keepUncovered(branch, cut, ids[2]), cut);
  });

  it("leaves the cut when it cannot be there", () => {
    const { manager, ids } = session(3);
    const call = manager.appendMessage({ ...assistant("calling"), content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }], stopReason: "toolUse" });
    const result = manager.appendMessage({ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "out" }], isError: false, timestamp: 1 });
    manager.appendMessage(user("last"));
    const branch = manager.getBranch();
    const cut = buildOwnCut(branch, 1);

    // A tool result cannot start the kept part: its call would be compacted away.
    assert.equal(keepUncovered(branch, cut, result), cut);
    assert.equal(keepUncovered(branch, cut, call).firstKeptEntryId, call);
    // Nothing would be compacted, or the entry is on another branch.
    assert.equal(keepUncovered(branch, cut, ids[0]), cut);
    assert.equal(keepUncovered(branch, cut, "elsewhere"), cut);
  });
});
