import assert from "node:assert/strict";

export const finalAnswer = "all commands are done";

export function writeThrough(message) {
  if (message.role === "assistant" && message.content[0]?.text === finalAnswer) return finalAnswer;
  return message.content.find((part) => part.type === "tool_result")?.tool_use_id;
}

export async function runCommands(session, mock, { manual, ahead }) {
  let entries;
  try {
    await session.say("run the commands");
    if (manual) await session.client.compact();
    if (!manual && !ahead) await mock.waitForFinalWrite();
    entries = await session.entries();
  } finally {
    try {
      await session.stop();
    } finally {
      await mock.close();
    }
  }
  if (!manual && !ahead) checkInRunWrites(entries, mock.writes);
  return entries;
}

export function checkInRunWrites(entries, writes) {
  const last = entries.findLast((entry) => entry.type === "message");
  assert.equal(last.message.role, "assistant");
  assert.equal(last.message.stopReason, "stop");
  assert.equal(last.message.content[0].text, finalAnswer);

  const compactions = entries.filter((entry) => entry.type === "compaction");
  const consumed = entries.indexOf(compactions.at(-1)) > entries.indexOf(last);
  assert.equal(writes.length, compactions.length + (consumed ? 0 : 1), "one write per compaction plus any unused final write");
  assert.equal(writes.at(-1).through, finalAnswer, "the last write includes the final answer");

  let previousCut = -1;
  for (const [i, entry] of compactions.entries()) {
    const record = entry.details.hybridMemory;
    const { id, through } = writes[i];
    assert.ok(record.text.split("\n").includes(`- Write ${id}`), `compaction ${i} used write ${id}`);
    const covered = entries.findIndex((item) => item.id === record.coveredThrough);
    assert.ok(covered > previousCut && covered < entries.indexOf(entry), `write ${id} covers a new turn`);
    const message = entries[covered].message;
    if (entries[covered] === last) {
      assert.equal(through, finalAnswer);
      assert.match(record.text, /^- Result \(#\d+\)$/m);
    } else {
      assert.equal(message.role, "toolResult");
      assert.equal(through, message.toolCallId, `write ${id} covers the recorded tool result`);
      assert.match(record.text, /^- Result$/m);
    }
    previousCut = entries.indexOf(entry);
  }
}
