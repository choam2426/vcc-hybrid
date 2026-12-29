// node test/e2e/live-request.mjs
//
// Runs Pi against a local stand-in for the Anthropic Messages endpoint and
// checks that the index writer's request repeats a request the agent sent and
// only adds to it: at a manual compaction, at compactions in the middle of a
// run, and when the index is written ahead while the agent keeps working.
// Needs no credentials and no network.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageManifest, PiSession, prepareAgent, stagePackage } from "./harness.mjs";
import { finalAnswer, runCommands, writeThrough } from "./in-run.mjs";

const MODEL = { provider: "mock", id: "mock-1" };
const WRITER_MARK = "[Context manager]";

const textOf = (message) =>
  typeof message.content === "string"
    ? message.content
    : message.content.map((part) => part.text ?? (typeof part.content === "string" ? part.content : JSON.stringify(part.content ?? ""))).join("\n");
const hasToolResult = (message) => Array.isArray(message.content) && message.content.some((part) => part.type === "tool_result");
const withoutCacheMarks = (value) => JSON.stringify(value, (key, item) => (key === "cache_control" ? undefined : item));

/**
 * Answers `commands` tool calls, one per request, then text. The writer's
 * request gets an index after `writerDelayMs`, during which the agent's own
 * requests are still answered at once.
 */
async function endpoint(commands, outputChars, writerDelayMs) {
  const requests = [];
  const writes = [];
  let issued = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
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
      const isWriter = textOf(last).includes(WRITER_MARK);
      if (isWriter) {
        const through = writeThrough(body.messages.at(-2));
        writes.push({ id, through });
        if (through === finalAnswer) server.emit("finalWrite");
        say(`- Write ${id}\n- Commands — step-0 printed (#1, #3)\n- Result ("${finalAnswer}")`);
      } else if (issued < commands && (hasToolResult(last) || issued === 0)) {
        events.push(
          { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${id}`, name: "bash", input: {} } },
          { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: `echo step-${issued++} ${"x".repeat(outputChars)}` }) } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } },
        );
      } else say(finalAnswer);
      events.push({ type: "message_stop" });
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        res.end();
      }, isWriter ? writerDelayMs : 0);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests, writes, url: `http://127.0.0.1:${server.address().port}`,
    close: () => server[Symbol.asyncDispose](),
    async waitForFinalWrite() {
      if (!writes.some(({ through }) => through === finalAnswer)) {
        await once(server, "finalWrite", { signal: AbortSignal.timeout(10_000) });
      }
    },
  };
}

async function run(name, { commands, compaction, manual, ahead, window = 200_000, outputChars = 400, writerDelayMs = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), "vcc-hybrid-live-"));
  const agentDir = join(dir, "agent");
  const mock = await endpoint(commands, outputChars, writerDelayMs);
  const packageDir = stagePackage(join(dir, "package"));
  const extensions = [...packageManifest.pi.extensions, "./probe.ts"];
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ ...packageManifest, pi: { extensions } }));
  writeFileSync(join(packageDir, "probe.ts"), `export default function (pi) {
    for (const name of ["hidden_middle", "visible_probe", "hidden_end"]) {
      pi.registerTool({
        name, label: name, description: "Original", parameters: { type: "object", properties: {} },
        prepareLoadout() {
          return { hiddenDeclarations: ["hidden_middle", "hidden_end"], descriptions: { visible_probe: "Visible" } };
        },
        async execute() { throw new Error("not called"); },
      });
    }
  }`);
  prepareAgent(agentDir, { packageDir, providerNames: [], settings: { compaction } });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: { mock: { baseUrl: mock.url, api: "anthropic-messages", apiKey: "none", models: [{ id: MODEL.id, contextWindow: window, maxTokens: 8000, reasoning: false }] } },
  }));
  const session = await new PiSession({ agentDir, cwd: dir, sessionDir: join(dir, "sessions"), model: MODEL }).start();
  try {
    const entries = await runCommands(session, mock, { manual, ahead });
    const compactions = entries.filter((entry) => entry.type === "compaction");
    const records = compactions.map((entry) => entry.details.hybridMemory);
    const isWriter = (body) => textOf(body.messages.at(-1)).includes(WRITER_MARK);
    const writers = mock.requests.flatMap((body, i) => (isWriter(body) ? [i] : []));

    if (process.env.DEBUG_LIVE) {
      console.log(entries.map((e) => (e.type === "compaction" ? `C(${JSON.stringify(e.details.hybridMemory.written)} kept ${e.firstKeptEntryId})` : e.type === "message" ? e.message.role[0] : e.type)).join(" "));
      console.log(mock.requests.map((body) => `${isWriter(body) ? "W" : "a"}${body.messages.length}:${Math.ceil(JSON.stringify(body.messages).length / 4)}`).join(" "));
      console.log(JSON.stringify(session.notes));
      console.log(session.events.filter((e) => /compaction|error|retry/.test(e.type)).map((e) => JSON.stringify(e).slice(0, 300)).join("\n"));
    }
    assert.ok(records.length >= (manual ? 1 : 2), `${name}: compactions ${records.length}`);
    const savedTools = entries.flatMap(({ message }) => message?.toolsAdded?.map((tool) => tool.name) ?? []);
    assert.deepEqual(savedTools.slice(-3), ["hidden_middle", "visible_probe", "hidden_end"], `${name}: active tools`);
    for (const record of records) {
      assert.deepEqual([record.written.request, record.written.reason], ["live", undefined], name);
      assert.equal(record.written.prefix, "matched", name);
    }
    if (ahead) {
      // The run may end with one more index written and no compaction to use it.
      assert.ok(writers.length === records.length || writers.length === records.length + 1, `${name}: writer requests ${writers.length}`);
      for (const [at, entry] of compactions.entries()) {
        assert.equal(records[at].written.ahead, true, `${name}: compaction ${at} used the index written ahead`);
        // Everything after the last message the index read stays in the context; the usual rule may keep more.
        const covered = entries.findIndex(({ id }) => id === records[at].coveredThrough);
        const kept = entries.findIndex(({ id }) => id === entry.firstKeptEntryId);
        assert.ok(covered >= 0 && kept >= 0 && kept <= covered + 1, `${name}: compaction ${at} keeps what the index did not read`);
        if (at === 0) assert.equal(kept, covered + 1, `${name}: the first compaction cuts right after the index`);
      }
    } else if (manual) {
      assert.equal(writers.length, records.length, `${name}: one writer request per compaction`);
    }
    for (const i of writers) {
      const writer = mock.requests[i];
      // While the agent works, its next request can arrive before the writer's.
      const agent = mock.requests.slice(0, i).findLast((body) => !isWriter(body) && body.messages.length < writer.messages.length);
      assert.equal(withoutCacheMarks(writer.system), withoutCacheMarks(agent.system), `${name}: system prompt`);
      assert.equal(agent.tools.some(({ name }) => name.startsWith("hidden_")), false, name);
      assert.equal(agent.tools.find(({ name }) => name === "visible_probe")?.description, "Visible", name);
      assert.equal(withoutCacheMarks(writer.tools), withoutCacheMarks(agent.tools), `${name}: tools`);
      assert.ok(writer.messages.length > agent.messages.length, `${name}: writer adds messages`);
      agent.messages.forEach((message, at) => assert.equal(withoutCacheMarks(writer.messages[at]), withoutCacheMarks(message), `${name}: message ${at}`));
      for (const key of Object.keys(agent)) {
        if (!["system", "tools", "messages"].includes(key)) assert.deepEqual(writer[key], agent[key], `${name}: ${key}`);
      }
    }
    assert.match(textOf(mock.requests[0].messages[0]), /\[#\d+\]$/, `${name}: first request numbers the prompt`);
    const saved = entries.filter((entry) => entry.type === "message");
    assert.ok(saved.every((entry) => !/\[#\d+\]$|\[preceding assistant:/.test(textOf(entry.message))), `${name}: no number saved`);
    assert.ok(compactions.every((entry) => entry.summary.includes("[State Index]")), `${name}: the index ends each summary`);
    assert.ok(mock.requests.some((body) => body.messages.some((message) => textOf(message).includes("[preceding assistant: #"))), name);
    if (manual || ahead) assert.match(records.at(-1).text, ahead ? /^- Result$/m : /^- Result \(#\d+\)$/m, name);
    // After a compaction in the middle of a run the agent goes on to the end.
    assert.equal(textOf(mock.requests.findLast((body) => !textOf(body.messages.at(-1)).includes(WRITER_MARK)).messages.at(-1)).includes(`step-${commands - 1}`), true, name);
    console.log(`ok - ${name}: ${records.length} compaction(s), ${mock.requests.length} requests`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await run("manual compaction", { commands: 2, manual: true, compaction: { keepRecentTokens: 20 } });
await run("compaction during a run", {
  commands: 8,
  compaction: { enabled: true, keepRecentTokens: 300, modelOverrides: { [`${MODEL.provider}/${MODEL.id}`]: { reserveTokens: 200_000 - 1000 } } },
});
// Window 40K: compaction above 8K, and the index is written from 2K on (15% of the window earlier).
// keepRecentTokens 3000 puts the retention ceiling at 9.4K, above what accumulates in between.
await run("index written ahead of the compaction", {
  commands: 20,
  ahead: true,
  window: 40_000,
  outputChars: 2000,
  writerDelayMs: 300,
  compaction: { enabled: true, reserveTokens: 32_000, keepRecentTokens: 3000 },
});
