import assert from "node:assert/strict";
import { test } from "node:test";
import { checkInRunWrites, runCommands, writeThrough } from "./e2e/in-run.mjs";

const tool = { type: "message", id: "a", message: { role: "toolResult", toolCallId: "tool_1" } };
const answer = { role: "assistant", content: [{ type: "text", text: "all commands are done" }] };
const stop = { type: "message", id: "b", message: { ...answer, stopReason: "stop" } };
const compact = (coveredThrough, text) => ({ type: "compaction", details: { hybridMemory: { coveredThrough, text } } });
const beforeFinal = [tool, compact("a", "- Write 2\n- Result"), stop];
const afterFinal = [...beforeFinal, compact("b", "- Write 4\n- Result (#4)")];
const first = { id: 2, through: writeThrough({ role: "user", content: [{ type: "tool_result", tool_use_id: "tool_1" }] }) };
const final = { id: 4, through: writeThrough(answer) };

test("the final write can be consumed or left unused after the last compaction", () => {
  checkInRunWrites(afterFinal, [first, final]);
  checkInRunWrites(beforeFinal, [first, final]);
});

test("a duplicate received during shutdown fails before the run can pass", async () => {
  const pending = [];
  const session = {
    say() {},
    entries: () => beforeFinal,
    async stop() {
      await Promise.resolve();
      pending.push({ ...final, id: 5 });
    },
  };
  const mock = {
    writes: [first, final],
    waitForFinalWrite() {},
    async close() {
      const received = pending.splice(0);
      await Promise.resolve();
      this.writes.push(...received);
    },
  };
  await assert.rejects(runCommands(session, mock, {}), /one write per compaction/);
});

test("a missing final write fails even when every saved compaction has a write", () => {
  assert.throws(() => checkInRunWrites(beforeFinal, [first]), /one write per compaction/);
});

test("an unused final write cannot stand in for a missing consumed write", () => {
  assert.throws(() => checkInRunWrites(beforeFinal, [final, { ...final, id: 5 }]), /used write 4/);
});

test("the response id alone cannot hide a duplicate of an earlier turn", () => {
  const duplicate = { ...first, id: 4 };
  assert.throws(() => checkInRunWrites(afterFinal, [first, duplicate]), /includes the final answer/);
  assert.throws(() => checkInRunWrites(beforeFinal, [first, duplicate]), /includes the final answer/);
});

test("a duplicate final request is not an unused write when the final compaction consumed one", () => {
  assert.throws(() => checkInRunWrites(afterFinal, [first, final, { ...final, id: 5 }]), /one write per compaction/);
});

test("the request must end at the tool result the compaction recorded", () => {
  assert.throws(() => checkInRunWrites(afterFinal, [{ ...first, through: "tool_2" }, final]), /recorded tool result/);
});
