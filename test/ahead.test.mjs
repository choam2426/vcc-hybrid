import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jiti, session } from "./helpers.mjs";

const { aheadStartTokens, AheadWriter } = await jiti.import("../extension/ahead.ts");

const ready = (text = "- x") => ({ record: { status: "ready", text, coveredThrough: "id" } });
const failed = () => ({ record: { status: "failed", reason: "provider-error" } });
const signal = () => new AbortController().signal;
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("aheadStartTokens", () => {
  it("is 30K below the compaction threshold", () => {
    assert.equal(aheadStartTokens(272_000, 16_384), 272_000 - 16_384 - 30_000);
  });

  it("is 15% of the window below the threshold when that is less than 30K", () => {
    assert.equal(aheadStartTokens(128_000, 16_384), 128_000 - 16_384 - 19_200);
  });
});

describe("AheadWriter", () => {
  it("has nothing before a write starts", async () => {
    const { manager } = session(2);
    assert.equal(await new AheadWriter().take(manager.getBranch(), false, signal()), "not-started");
  });

  it("gives the finished index with the entry it was written through, and writes no second one", async () => {
    const { manager, ids } = session(2);
    const ahead = new AheadWriter();
    ahead.start(ids[3], async () => ready());
    await settle();

    assert.equal(ahead.canStart, false);
    assert.deepEqual(await ahead.take(manager.getBranch(), false, signal()), { ...ready(), through: ids[3] });
  });

  it("makes a compaction wait for a write that is still running", async () => {
    const { manager, ids } = session(2);
    const ahead = new AheadWriter();
    let finish;
    ahead.start(ids[3], () => new Promise((resolve) => { finish = resolve; }));
    let taken;
    const waiting = ahead.take(manager.getBranch(), false, signal()).then((result) => { taken = result; });
    await settle();
    assert.equal(taken, undefined);

    finish(ready("- late"));
    await waiting;
    assert.equal(taken.record.text, "- late");
  });

  it("stops waiting when the compaction is cancelled, and keeps the write", async () => {
    const { manager, ids } = session(2);
    const ahead = new AheadWriter();
    let finish;
    ahead.start(ids[3], () => new Promise((resolve) => { finish = resolve; }));
    const cancel = new AbortController();
    const waiting = ahead.take(manager.getBranch(), false, cancel.signal);
    cancel.abort();
    await assert.rejects(waiting, { name: "AbortError" });

    finish(ready());
    assert.equal((await ahead.take(manager.getBranch(), false, signal())).record.text, "- x");
  });

  it("tries once more after a failed write, then stops", async () => {
    const { manager, ids } = session(2);
    const ahead = new AheadWriter();
    ahead.start(ids[3], async () => failed());
    await settle();
    assert.equal(ahead.canStart, true);
    assert.equal(await ahead.take(manager.getBranch(), false, signal()), "failed");

    ahead.start(ids[3], async () => { throw new Error("network"); });
    await settle();
    assert.equal(ahead.canStart, false);
    assert.equal(await ahead.take(manager.getBranch(), false, signal()), "failed");
  });

  it("does not use an index written for another branch or before a compaction", async () => {
    const { manager, ids } = session(2);
    const ahead = new AheadWriter();
    ahead.start("elsewhere", async () => ready());
    assert.equal(await ahead.take(manager.getBranch(), false, signal()), "stale");

    ahead.reset();
    ahead.start(ids[1], async () => ready());
    manager.appendCompaction("summary", ids[2], 1000, undefined, false);
    assert.equal(await ahead.take(manager.getBranch(), false, signal()), "stale");
  });

  it("does not use it when the user gave the compaction a focus", async () => {
    const { manager, ids } = session(2);
    const ahead = new AheadWriter();
    ahead.start(ids[3], async () => ready());
    assert.equal(await ahead.take(manager.getBranch(), true, signal()), "focus");
  });

  it("stops the running write on reset and can start again", async () => {
    const ahead = new AheadWriter();
    let seen;
    ahead.start("id", (abort) => { seen = abort; return new Promise(() => {}); });
    ahead.reset();
    assert.equal(seen.aborted, true);
    assert.equal(ahead.canStart, true);
  });
});
