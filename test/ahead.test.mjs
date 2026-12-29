import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jiti, session, usage } from "./helpers.mjs";

const { aheadStartTokens, AheadWriter } = await jiti.import("../extension/ahead.ts");

const ready = (text = "- x", spent) => ({ record: { status: "ready", text, coveredThrough: "id" }, ...(spent ? { usage: spent } : {}) });
const failed = (spent) => ({ record: { status: "failed", reason: "provider-error" }, ...(spent ? { usage: spent } : {}) });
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
    assert.deepEqual(await new AheadWriter().take(manager.getBranch(), false, signal()), { miss: "not-started" });
  });

  it("gives the finished index with the entry it was written through, and writes no second one", async () => {
    const { manager, ids } = session(2);
    const ahead = new AheadWriter();
    ahead.start(ids[3], async () => ready());
    await settle();

    assert.equal(ahead.canStart, false);
    assert.deepEqual(await ahead.take(manager.getBranch(), false, signal()), { index: { ...ready(), through: ids[3] } });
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
    assert.equal(taken.index.record.text, "- late");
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
    assert.equal((await ahead.take(manager.getBranch(), false, signal())).index.record.text, "- x");
  });

  it("tries once more after a failed write, then stops", async () => {
    const { manager, ids } = session(2);
    const ahead = new AheadWriter();
    ahead.start(ids[3], async () => failed());
    await settle();
    assert.equal(ahead.canStart, true);
    assert.deepEqual(await ahead.take(manager.getBranch(), false, signal()), { miss: "failed" });

    ahead.start(ids[3], async () => { throw new Error("network"); });
    await settle();
    assert.equal(ahead.canStart, false);
    assert.deepEqual(await ahead.take(manager.getBranch(), false, signal()), { miss: "failed" });
  });

  it("reports what every write since the last reset has spent, failed ones included", async () => {
    const { manager, ids } = session(2);
    const ahead = new AheadWriter();
    ahead.start(ids[3], async () => failed(usage(1000, 5)));
    await settle();
    assert.deepEqual(await ahead.take(manager.getBranch(), false, signal()), { miss: "failed", usage: usage(1000, 5) });

    ahead.start(ids[3], async () => ready("- x", usage(100, 10)));
    const spent = (await ahead.take(manager.getBranch(), false, signal())).usage;
    assert.deepEqual([spent.input, spent.output], [1100, 15]);

    ahead.reset();
    assert.deepEqual(await ahead.take(manager.getBranch(), false, signal()), { miss: "not-started" });
  });

  it("does not count a write that finishes after a reset", async () => {
    const { manager, ids } = session(2);
    const ahead = new AheadWriter();
    let finish;
    ahead.start(ids[3], () => new Promise((resolve) => { finish = resolve; }));
    ahead.reset();
    finish(ready("- old", usage(1000, 5)));
    await settle();
    assert.deepEqual(await ahead.take(manager.getBranch(), false, signal()), { miss: "not-started" });
  });

  it("does not use an index written for another branch or before a compaction", async () => {
    const { manager, ids } = session(2);
    const ahead = new AheadWriter();
    ahead.start("elsewhere", async () => ready());
    assert.deepEqual(await ahead.take(manager.getBranch(), false, signal()), { miss: "stale" });

    ahead.reset();
    ahead.start(ids[1], async () => ready());
    manager.appendCompaction("summary", ids[2], 1000, undefined, false);
    assert.deepEqual(await ahead.take(manager.getBranch(), false, signal()), { miss: "stale" });
  });

  it("keeps a focus miss separate from writes after a reset", async () => {
    const { manager, ids } = session(2);
    const ahead = new AheadWriter();
    ahead.start(ids[3], async () => ready());
    const taken = await ahead.take(manager.getBranch(), true, signal());
    assert.equal(taken.miss, "focus");
    ahead.reset();
    ahead.start(ids[3], async () => ready("- new", usage(50, 5)));
    assert.deepEqual((await ahead.take(manager.getBranch(), false, signal())).usage, usage(50, 5));
    assert.equal(taken.usage, undefined);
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
