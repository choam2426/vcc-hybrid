// node test/e2e/live-request.mjs
//
// Runs Pi against a local stand-in for the Anthropic Messages endpoint and
// checks that the index writer's request repeats the agent's last request and
// only adds to it, at a manual compaction and at compactions in the middle of
// a run. Needs no credentials and no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiSession, prepareAgent, stagePackage } from "./harness.mjs";

const WINDOW = 200_000;
const MODEL = { provider: "mock", id: "mock-1" };
const WRITER_MARK = "[Context manager]";

const textOf = (message) =>
  typeof message.content === "string"
    ? message.content
    : message.content.map((part) => part.text ?? (typeof part.content === "string" ? part.content : JSON.stringify(part.content ?? ""))).join("\n");
const hasToolResult = (message) => Array.isArray(message.content) && message.content.some((part) => part.type === "tool_result");
const withoutCacheMarks = (value) => JSON.stringify(value, (key, item) => (key === "cache_control" ? undefined : item));

/** Answers `commands` tool calls, one per request, then text. The writer's request gets an index. */
async function endpoint(commands) {
  const requests = [];
  let issued = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const id = requests.length;
      const last = body.messages.at(-1);
      const events = [{
        type: "message_start",
        message: {
          id: `msg_${id}`, type: "message", role: "assistant", content: [], model: MODEL.id, stop_reason: null, stop_sequence: null,
          // Pi reads the context size from here.
          usage: { input_tokens: Math.ceil(JSON.stringify(body.messages).length / 4), output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }];
      const say = (text) => events.push(
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
      );
      if (textOf(last).includes(WRITER_MARK)) say('- Commands — step-0 printed (#1, #3)\n- Result ("all commands are done")');
      else if (issued < commands && (hasToolResult(last) || issued === 0)) {
        events.push(
          { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${id}`, name: "bash", input: {} } },
          { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: `echo step-${issued++} ${"x".repeat(400)}` }) } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } },
        );
      } else say("all commands are done");
      events.push({ type: "message_stop" });
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

async function run(name, { commands, compaction, manual }) {
  const dir = mkdtempSync(join(tmpdir(), "vcc-hybrid-live-"));
  const agentDir = join(dir, "agent");
  const mock = await endpoint(commands);
  prepareAgent(agentDir, { packageDir: stagePackage(join(dir, "package")), providerNames: [], settings: { compaction } });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: { mock: { baseUrl: mock.url, api: "anthropic-messages", apiKey: "none", models: [{ id: MODEL.id, contextWindow: WINDOW, maxTokens: 8000, reasoning: false }] } },
  }));
  const session = await new PiSession({ agentDir, cwd: dir, sessionDir: join(dir, "sessions"), model: MODEL }).start();
  try {
    await session.say("run the commands");
    if (manual) await session.client.compact();
    const records = (await session.compactions()).map((entry) => entry.details.hybridMemory);
    const writers = mock.requests.flatMap((body, i) => (textOf(body.messages.at(-1)).includes(WRITER_MARK) ? [i] : []));

    assert.ok(records.length >= (manual ? 1 : 2), `${name}: compactions ${records.length}`);
    assert.equal(writers.length, records.length, `${name}: one writer request per compaction`);
    for (const record of records) assert.deepEqual([record.written.request, record.written.reason], ["live", undefined], name);
    for (const i of writers) {
      const agent = mock.requests[i - 1];
      const writer = mock.requests[i];
      assert.equal(withoutCacheMarks(writer.system), withoutCacheMarks(agent.system), `${name}: system prompt`);
      assert.equal(withoutCacheMarks(writer.tools), withoutCacheMarks(agent.tools), `${name}: tools`);
      assert.ok(writer.messages.length > agent.messages.length, `${name}: writer adds messages`);
      agent.messages.forEach((message, at) => assert.equal(withoutCacheMarks(writer.messages[at]), withoutCacheMarks(message), `${name}: message ${at}`));
      for (const key of Object.keys(agent)) {
        if (!["system", "tools", "messages"].includes(key)) assert.deepEqual(writer[key], agent[key], `${name}: ${key}`);
      }
    }
    // The last assistant message has no number; the quotation resolves to it.
    assert.match(records.at(-1).text, /^- Result \(#\d+\)$/m, name);
    // After a compaction in the middle of a run the agent goes on to the end.
    assert.equal(textOf(mock.requests.findLast((body) => !textOf(body.messages.at(-1)).includes(WRITER_MARK)).messages.at(-1)).includes(`step-${commands - 1}`), true, name);
    console.log(`ok - ${name}: ${records.length} compaction(s), ${mock.requests.length} requests`);
  } finally {
    await session.stop();
    mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

await run("manual compaction", { commands: 2, manual: true, compaction: { keepRecentTokens: 20 } });
await run("compaction during a run", {
  commands: 8,
  compaction: { enabled: true, keepRecentTokens: 300, modelOverrides: { [`${MODEL.provider}/${MODEL.id}`]: { reserveTokens: WINDOW - 1000 } } },
});
