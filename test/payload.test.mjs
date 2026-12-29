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

  it("requires the same ordered tools even when messages grow", () => {
    const read = { name: "read", parameters: { properties: { cache_control: { type: "string" } } } };
    const write = { name: "write" };
    assert.equal(extendsPayload(last, next({ tools: [...last.tools, write] })), false);
    assert.equal(extendsPayload({ messages: [] }, next()), false);
    assert.equal(extendsPayload({ ...last, tools: [read, write] }, next({ tools: [write, read] })), false);
    assert.equal(extendsPayload({ ...last, tools: [read] }, next({ tools: [{ name: "read", parameters: { properties: {} } }] })), false);
    assert.equal(extendsPayload(last, next({ tools: [{ name: "read", cache_control: { type: "ephemeral" } }] })), true);
  });

  it("checks nested and inline declarations without treating tool results as declarations", () => {
    for (const key of ["config", "toolConfig", "context"]) {
      assert.equal(extendsPayload({ [key]: { tools: [] } }, { [key]: { tools: last.tools } }), false);
    }
    const input = [{ type: "additional_tools", tools: last.tools }];
    assert.equal(extendsPayload({ input }, { input: [...input, { type: "function_call_output", output: "ok" }] }), true);
    assert.equal(extendsPayload({ input }, { input: [...input, { type: "tool_search_output", tools: last.tools }] }), false);
    const change = { role: "system", content: [{ type: "tool_addition", tool: { type: "tool_definition", definition: last.tools[0] } }] };
    assert.equal(extendsPayload(last, next({ messages: [...last.messages, change] })), false);
  });

  it("checks the message prefix inside a reported transcript context", () => {
    const wrap = (messages, tools = last.tools) => ({ model: "m", context: { messages, tools } });
    assert.equal(extendsPayload(wrap(last.messages), wrap(next().messages, [])), false);
    assert.equal(extendsPayload(wrap(last.messages), wrap(next().messages, [{ name: "other" }])), false);
    assert.equal(extendsPayload(wrap(last.messages), wrap(next().messages)), true);
    assert.equal(extendsPayload(wrap(last.messages), wrap([{ role: "user", content: "changed" }])), false);
    assert.equal(extendsPayload(wrap(last.messages), { model: "m" }), false);
  });

  it("rejects a request with fewer messages, and anything that is not a request object", () => {
    assert.equal(extendsPayload(next(), last), false);
    assert.equal(extendsPayload(undefined, next()), false);
    assert.equal(extendsPayload(last, "body"), false);
  });
});
