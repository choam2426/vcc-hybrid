import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jiti } from "./helpers.mjs";

const { extendsPayload } = await jiti.import("../extension/payload.ts");

const last = {
  model: "m",
  max_tokens: 32000,
  system: [{ type: "text", text: "You are Pi." }],
  tools: [{ name: "read" }],
  messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
};
const next = (changes = {}) => ({
  ...last,
  max_tokens: 9000,
  messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: "write the index" }],
  ...changes,
});

describe("extendsPayload", () => {
  it("accepts a request that repeats the last one and adds messages", () => {
    assert.equal(extendsPayload(last, next()), true);
  });

  it("ignores where the cache marker is and the output limit", () => {
    const marked = next();
    marked.messages[2] = { role: "user", content: [{ type: "text", text: "write the index", cache_control: { type: "ephemeral" } }] };
    assert.equal(extendsPayload(last, marked), true);
  });

  it("rejects a changed system prompt, tool list, earlier message or model", () => {
    assert.equal(extendsPayload(last, next({ system: [{ type: "text", text: "You are Pi. Today is Monday." }] })), false);
    assert.equal(extendsPayload(last, next({ tools: [] })), false);
    assert.equal(extendsPayload(last, next({ messages: [{ role: "user", content: "hi there" }, { role: "user", content: "write the index" }] })), false);
    assert.equal(extendsPayload(last, next({ model: "other" })), false);
  });

  it("rejects a request with fewer messages, and anything that is not a request object", () => {
    assert.equal(extendsPayload(next(), last), false);
    assert.equal(extendsPayload(undefined, next()), false);
    assert.equal(extendsPayload(last, "body"), false);
  });
});
