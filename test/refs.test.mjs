import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jiti, user } from "./helpers.mjs";

const { checkCitations, resolveQuotes, withNumber } = await jiti.import("../extension/refs.ts");

const upTo = (max) => (n) => n <= max;

describe("withNumber", () => {
  it("appends the number as its own block and leaves the text as it was", () => {
    assert.deepEqual(withNumber(user("hello"), 12).content, [{ type: "text", text: "hello" }, { type: "text", text: "[#12]" }]);
    const result = { role: "toolResult", toolCallId: "c", toolName: "read", content: [{ type: "text", text: "out" }], isError: false, timestamp: 1 };
    assert.deepEqual(withNumber(result, 3).content, [{ type: "text", text: "out" }, { type: "text", text: "[#3]" }]);
    assert.deepEqual(withNumber({ ...result, content: [] }, 3).content, [{ type: "text", text: "[#3]" }]);
  });

  it("replaces a number copied in from another message", () => {
    const copied = { role: "user", content: [{ type: "text", text: "again" }, { type: "text", text: "[#4]" }], timestamp: 1 };
    assert.deepEqual(withNumber(copied, 9).content, [{ type: "text", text: "again" }, { type: "text", text: "[#9]" }]);
  });

  it("does not number assistant messages", () => {
    assert.equal(withNumber({ role: "assistant", content: [{ type: "text", text: "a" }] }, 1), undefined);
  });
});

describe("resolveQuotes", () => {
  const find = (quote) => ({ "the plan is approved": 8, "ran npm test, all green": 11 })[quote];

  it("replaces a quotation with the number of the message it comes from", () => {
    assert.deepEqual(resolveQuotes('- Plan — approved (#7, "the plan is approved")\n- Tests ("ran npm test, all green")', find), {
      text: "- Plan — approved (#7, #8)\n- Tests (#11)",
      dropped: 0,
    });
  });

  it("removes a quotation no message contains, and the list when nothing is left", () => {
    assert.deepEqual(resolveQuotes('- Plan (#7, "never said")\n- Tests ("never said")', find), { text: "- Plan (#7)\n- Tests", dropped: 2 });
  });

  it("leaves quotations outside citation lists alone", () => {
    const text = '- Error — "ran npm test, all green" was printed (#11)\n- Flag (default "off")';
    assert.deepEqual(resolveQuotes(text, find), { text, dropped: 0 });
  });
});

describe("checkCitations", () => {
  it("leaves valid citations as written", () => {
    const text = "- Release — Monday (#3, #12)\n- Tests — pass (#7~#9)";
    assert.deepEqual(checkCitations(text, upTo(20)), { text, dropped: 0, wide: 0 });
  });

  it("drops numbers that are not messages, and the list when none is left", () => {
    assert.deepEqual(checkCitations("- A — x (#3, #99)\n- B — y (#77)\n- C — z (#5~#80)", upTo(20)), {
      text: "- A — x (#3)\n- B — y\n- C — z (#5)",
      dropped: 3,
      wide: 0,
    });
  });

  it("rewrites ref lists to # numbers", () => {
    assert.equal(checkCitations("- Host(refs 5, 29, 33~42, 44) — up", upTo(50)).text, "- Host(#5, #29, #33~#42, #44) — up");
    assert.equal(checkCitations("- Spec (ref 4) — read", upTo(50)).text, "- Spec (#4) — read");
  });

  it("counts ranges wider than five messages", () => {
    assert.equal(checkCitations("- A (#1~#5)\n- B (#10~#40)\n- C (refs 2~9)", upTo(50)).wide, 2);
  });

  it("does not touch numbers that are not citation lists", () => {
    const text = "- Steps (1~9) done; PR #4512 merged (see #4512 later); checks (3) (#2)";
    assert.equal(checkCitations(text, upTo(20)).text, text);
  });
});
