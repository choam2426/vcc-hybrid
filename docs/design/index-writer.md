# Design: writing the index from the live conversation, ahead of compaction

This is the target design for the state-index writer. [method.md](../method.md) describes what `main` does today. When all four steps below have landed, this file is merged into method.md and removed.

## Why change

Seven compactions in real sessions (three main sessions, four worker subagents; Opus through `pi-claude-bridge`, 272K window) all succeeded, and none broke the work that followed. They showed three costs:

- **Citations drift.** About 4 of 70 sampled lines cited the wrong message: a tool call where the result was meant, a file line number, and ranges as wide as `#471~#521`. One index wrote `(refs 151~184)` on every line, copying the `ref` field name of the writer's JSON input.
- **Every compaction re-sends the conversation uncached.** The writer is a separate request holding 200–250K tokens of JSON, with `cacheRetention: "none"`.
- **The agent waits.** 20–64 seconds in these sessions; the BEAM median was 132 seconds.

Codex, Claude Code and at least eight Pi extensions summarize by repeating the live request and appending one instruction, which reads the provider's prompt cache. None of them keeps pointers to source messages. This design does both.

## The design

### 1. Message numbers are in the conversation

When Pi saves a user or tool-result message (`message_end`, before persistence), the extension appends one text block `[#N]` to it. `N` is the number recall already uses: the message's ordinal in the session file. The block is written once and never edited, so the cached prefix does not change. Editing an already-sent message would lose the cache, and some Claude models reject the request.

Assistant messages get no block; their content carries provider signatures. A statement made by the assistant is cited through the numbered message next to it.

The writer cites the numbers it sees. Code then checks every citation:

- a number that is not a message in the conversation is dropped;
- `ref N` and `refs N` are rewritten to `#N`;
- ranges wider than 5 messages are counted in the compaction record.

Messages saved before this version have no block. For those, the writer quotes a few words verbatim and code resolves the quote to a number; an unresolved quote is dropped.

### 2. The writer request is the live conversation plus one user message

The request repeats what the agent would send next: the same system prompt, tool definitions and messages, with the session model and thinking level. One user message is appended. It carries the instructions, the previous index, and which message numbers are leaving the context. Nothing in it is saved to the session; the index is stored with the compaction entry as today.

- Tools stay declared, because removing them changes the prefix. The instruction forbids tool calls, and a response that contains one is discarded.
- The extension rebuilds the request from the session projection. Before sending, it compares the rebuilt prefix with the last request the agent actually sent (seen in `before_provider_request`). If they differ, another extension is rewriting requests, and the writer uses the separate request below. A provider that does not report its requests, such as `pi-claude-bridge`, is not checked.
- The request needs 24K tokens left in the context window: 8K for the index, the rest for the instruction, the model's reasoning and Pi's safety margin. With less, the writer uses the separate request. So does a session with `images.blockImages`, where the agent's requests differ from the saved conversation.
- The request carries the session id, so the provider routes it to the session's cache, with `disableContinuation` so it does not advance the session's server-side thread. While the agent is working, a provider registered by an extension gets no session id: it may deliver a request with that id into the run in progress.
- A message without a number is cited by quoting four to ten of its words, `(#12, "words copied from it")`. Code replaces the quotation with the number of the message that contains it and drops one that no message contains.
- `vccHybrid.model` and `vccHybrid.thinking` are removed, with the switch to the session model on failure. A different model cannot read the session's cache.

### 3. The index is written ahead of compaction

After each assistant response and its tool results are saved (`turn_end`), the extension checks the context size. When it is within **30K tokens of the compaction threshold** (or 15% of the context window, if that is smaller), it starts the writer in the background on the conversation as it stands, through message `#K`. The agent keeps working. Main sessions and subagents take the same path: six of the seven observed compactions happened between tool calls, and a subagent's only idle moment is the end of its task.

- When compaction arrives and the writer is still running, compaction waits for it. Cancelling compaction cancels the wait; the 600-second limit applies.
- Compaction keeps everything after `#K` verbatim, so whatever the index does not cover is still in context. If that tail exceeds the retention ceiling (62.5K at Pi's default `keepRecentTokens`), the existing rule cuts it and the next index picks up the gap through `coveredThrough`.
- There is no second write before compaction.
- A failed background write is retried once at the next `turn_end`.
- The instruction tells the writer that work goes on while it writes: it records progress as of `#K` and leaves out what to do next unless the user stated it. The index is then shown under `[Evidence Index] (as of #K; later messages are newer)`, because the retained messages may have moved past what a line says.
- An index written ahead is not used when `/compact` is given a focus, or when the branch has changed since the write started (another compaction, or a branch that no longer contains `#K`). Starting a session, compacting and shutting down discard it.

In the observed sessions the last 30K tokens before compaction took 106 seconds or more to accumulate, longer than every measured write. A response grew the context by 1.3K at the median, 8.4K at the 90th percentile and 37.5K at most.

### 4. Without a finished index

Compaction can arrive with no index written ahead: one large tool result jumped past the threshold, the context overflowed, the prefix check failed, or both background attempts failed. Then the writer runs at compaction as a separate request, as it does today, with the session model. If that fails too, the previous index is kept and a warning is shown.

Manual `/compact` writes at compaction with the live-conversation request when there is room for it, otherwise with the separate request.

### 5. What a compaction records

`details.hybridMemory.written` holds the writer model, the write duration, which request answered (`live` or `separate`) and the reason when the live conversation was not used or did not answer. It also holds whether the index was written ahead (`ahead`), and otherwise why not (`notAhead`: `not-started`, `failed`, `focus` or `stale`). These are the numbers needed to tune the 30K margin.

## Provider notes

| Provider | Ahead-of-time request while the agent works | Cache |
|---|---|---|
| Anthropic (direct) | Independent request with `disableContinuation: true`, so the session's thread state is untouched | Read up to the previous turn |
| OpenAI Codex | Same `sessionId`, so the same `prompt_cache_key`. Whether a concurrent request shares the session websocket is not verified | Expected |
| `pi-claude-bridge` | Sent without `sessionId`: the bridge then imports the conversation into a new Claude Code session and leaves the running query alone. With the session id, the instruction would be delivered into the running query | Little while the agent works; read when idle with the session id |

Measured after step 2, with the writer running at compaction:

- **Request equality.** [test/e2e/live-request.mjs](../../test/e2e/live-request.mjs) runs Pi against a local stand-in for the Anthropic Messages endpoint. The writer's request had the same system prompt, tools and other fields as the agent's last request, and its messages began with that request's messages, at a manual compaction and at four compactions inside one run. It passes on Pi 1.6.0 and 1.8.0. Cache reads against the real Anthropic and OpenAI endpoints are not measured.
- **`pi-claude-bridge`, idle, with the session id** (Sonnet, manual `/compact`): 4.1 seconds; 11.2K of 13.0K input tokens read from cache. The next turn answered from the summary and index.
- **`pi-claude-bridge`, working, without the session id** (Sonnet, three compactions inside one six-command run): 4.5–5.4 seconds each; 0–3.4K of about 16K input tokens read from cache. The agent finished the run correctly. Each write leaves one Claude Code session file, as each compaction already does.

Measured after step 3, with the index written ahead:

- **Stand-in endpoint.** The same test runs a third session with a 40K window. Four compactions each used an index written ahead and kept everything after the last message the index read. It passes on Pi 1.6.0 and 1.8.0.
- **`pi-claude-bridge`, working** (Sonnet, twelve-command runs that compact at 50–80K tokens, five runs): every compaction used an index written ahead. Writes took 5.4–9.4 seconds and read 3.4–11.2K tokens from cache while writing 22.8–55.4K to it. Three runs finished all twelve commands. Two ended early, after their second compaction, with a reply that announced the next command without calling it. One of two runs of the previous version (`e70c5c5`) on the same task ended early in the same way, so this is not shown to come from writing ahead; the cause is not found.

## Steps

1. **Done.** Message numbers and citation checks. The summary's recall note is omitted when `vcc_hybrid_recall` is not an active tool. Writer model and duration are recorded. Quotes for unnumbered messages come with step 2, where the writer first reads messages without a `ref` field.
2. **Done.** The live-conversation request, used at compaction, with the prefix check and quotations for unnumbered messages. Until step 4, a session with `vccHybrid.model` set keeps the separate request.
3. **Done.** Writing ahead at `turn_end`, waiting at compaction, and keeping everything after `#K`.
4. Remove the `vccHybrid` settings; fold this document into method.md and the READMEs.

## Not in this design

- Showing the agent's reasoning to the writer.
- Re-running the benchmarks. The published numbers use the v0.1.0 prompt and stay labelled as such; what to measure for this design is decided after step 4.
