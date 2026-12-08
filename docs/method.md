# Method

`vcc-hybrid` compacts a conversation into two views: a rule-based summary, produced by `pi-vcc`, and a **state index** written by a model. The summary tells the model what was discussed; the index records what holds now and which source message supports it. A line might read `Release date — moved to Monday; Friday plan cancelled (#412)`. Recent conversation stays uncompacted, and older messages remain available through recall. This document describes the extension on `main`. The benchmark adapter uses the v0.1.0 index prompt.

## One compaction

1. The compactor selects the boundary and summarizes the older messages without calling a model. Smart tail retention is on; it does not exclude any message type or track commands.
2. The writer rewrites the index, one line per topic, with source message numbers (`#N`) and a 32,000-character budget (about 8K tokens). Each line states its subject as of the latest message and may cite messages that stay in the context. It preserves standing decisions and constraints, plus objectives, verified changes and dead ends when supported by the sources, and records a plan as what was planned at the cited message. Text after `/compact` other than `keep:N` becomes the writer's focus. The writer gets one of two requests, described under [The writer's request](#the-writers-request).
3. Code checks the citations. A quotation in a citation list, `(#12, "words copied from a message")`, is replaced with the number of the message that contains those words, or removed when none does. A parenthesized list made only of message numbers is rewritten to `(#1, #4~#6)`, including lists written as `(refs 1, 4~6)`. Numbers that are not messages of the session are removed, and a list left empty is dropped. Numbers elsewhere in a line are not touched.
4. Pi stores the result with the compaction entry. `details.hybridMemory.written` records the model that answered, the time the requests took, which request answered and why the live conversation was not used, and how many citations were removed or span more than five messages. On the current branch the extension inserts the latest index as a hidden `[Evidence Index]` message immediately after the summary. The model can use both before deciding whether to recall the source.

The latest usable index comes from a `vcc-hybrid` compaction with `details.hybridMemory` on the branch. Its `coveredThrough` marker identifies the start of the next update; the end is just before the new compaction boundary. A failed write or a compaction handled by Pi need not leave a permanent gap. For messages no longer projected by Pi, the writer applies the branch's `context_edit` entries so removed or replaced content stays that way.

## Writing the index ahead of compaction

After each assistant response and its tool results are saved, the extension checks the context size. Within 30K tokens of Pi's compaction threshold (or 15% of the context window, if that is smaller) it starts the writer in the background on the conversation as it stands, with the live-conversation request. The agent keeps working. When compaction arrives it takes that index, waiting if the write is still running, and keeps every message after the last one the index read, unless that exceeds the retention ceiling below. The index is then shown under `[Evidence Index] (as of #N; later messages are newer)`.

A failed background write is retried once. The writer runs at compaction instead when no index was written ahead, when both attempts failed, when `/compact` is given a focus, or when the branch changed after the write started. `details.hybridMemory.written` records `ahead`, or the reason as `notAhead`.

## The writer's request

**The live conversation.** The request repeats what the agent would send next (the same system prompt, tools and messages, with the session model and thinking level) and adds one user message with the instructions. The previous index is already in that conversation. The instruction names the first message number that stays in the context, and includes as text any messages that left the context before an index covered them. Because the request starts like the agent's own, the provider can read the session's prompt cache. Nothing from the request is saved to the session.

The extension rebuilds this request from the saved session. Before it is sent, the extension compares it with the last request the agent sent: the system prompt, tools and messages of that request must be the start of the new one. If another extension rewrites the agent's requests, they differ and the writer gets the separate request. A provider that does not report its requests is not checked. The request carries the session id for cache routing, without advancing the session's server-side thread. While the agent is working, a provider registered by an extension gets no session id, because it may tie the id to the run in progress. A reply that calls a tool is discarded.

**The separate request.** The writer receives a system prompt and one JSON message: the previous index, the messages newly covered by this compaction, and the full conversation that stays, each with its number. It does not see the rule-based summary. This request is sent uncached. It is used when:

- `vccHybrid.model` selects a model other than the session's;
- the context overflowed, or fewer than 24K tokens of the context window are free;
- `images.blockImages` is set, so the agent's requests differ from the saved conversation;
- the live request did not extend the agent's last request, failed, or was answered with a tool call.

## Recent conversation left uncompacted

The extension normally retains whole user turns. Its thresholds scale with Pi's `compaction.keepRecentTokens`, including model overrides. If the last user turn is no larger than one quarter of that setting, the compactor adds turns up to five quarters. If the retained turns exceed 2.5 times that upper threshold, it cuts back to the upper threshold. At Pi's default of 20K tokens, these thresholds are **5K, 25K and 62.5K**. Because it keeps whole turns, the retained part can exceed `keepRecentTokens`. An explicit `/compact keep:N` retains the last N user turns without this automatic adjustment.

Pi checks its own `keepRecentTokens` boundary *before* dispatching manual `/compact`. If even the previously retained turns plus subsequent messages are too short, Pi never calls the extension. It reports “Already compacted” if the last entry was a compaction, otherwise “Nothing to compact”.

## Message numbers in the conversation

When Pi saves a user or tool-result message, the extension appends its recall number as a text block of its own, `[#N]`. The agent can pass that number to `vcc_hybrid_recall`. The block is written once, before the message is first sent, so it never changes text a provider has cached. Assistant messages are not numbered because their content carries provider signatures. Messages saved before this version have no block. The summary, recall output and the writer's input leave the block out; they carry the number separately.

## Recall and forks

Use `/vcc-hybrid state` to inspect the index and `/vcc-hybrid recall <query>` to search the source yourself. The model uses `vcc_hybrid_recall`: answer from visible evidence if it settles the question; if a missing detail could change the answer and a source number is known, expand that message; otherwise search for the missing or conflicting evidence. Search excludes calls to the recall tool itself under both its installed name and the bench name `vcc_recall`. Merging summaries also strips stale recall instructions referring to the other name.

`#N` refers to a message's ordinal in the session file. Pi copies only the active branch to a fork, which can change ordinals when other branches exist. At fork startup the extension records the original ordinals in a `vcc-hybrid-refs` entry **only if they changed**. Compaction and recall both use this mapping, and new messages count from the next number in the original file. A fork made before the extension was installed does not have this mapping.

## Writer settings and limits

By default the writer uses the current session model and thinking level, as in the benchmarks. Set `vccHybrid.model` (`provider/model`) or `vccHybrid.thinking` (a Pi thinking level) in global or project `settings.json` to override them; the writer then always gets the separate request. A malformed setting, unknown model or missing authentication is reported, not silently replaced with the session default. Only `timeoutMs`, `maxRetries` and `maxRetryDelayMs` from Pi's `retry.provider` settings are forwarded.

A request has a 600-second timeout and allows two retries on transient HTTP 429 errors. If a configured model cannot fit the input or finish its request, the writer switches once to the session model and its thinking level, provided it is a different model. Provider failures (including runtime authentication errors), timeouts, and unusable responses all qualify. Invalid settings, cancellation and internal extension errors do not. The session model receives the same complete input. The compaction notice and `/vcc-hybrid state` show the model and the reason for the switch. Writer usage across both models, including failed responses, counts toward Pi's compaction cost. Waiting ends on timeout or cancellation even if the provider ignores the abort signal.

The writer model is expected to accept the previous index, the newly compacted messages and the retained conversation together.

## Failure handling and notifications

| Event | Result |
|---|---|
| Summary generation throws | Warn and let Pi perform its default compaction. |
| Nothing or too little to compact | On overflow or retry, defer to Pi; otherwise warn and cancel. |
| User aborts | Cancel compaction. |
| Writer model cannot be resolved | Compact with the `pi-vcc` summary only and warn. |
| Configured writer cannot fit the input or finish its request | Continue with the session model if different. |
| Live-conversation request cannot be used or fails | Send the separate request, and record the reason. |
| Index update fails | Keep the previous index and coverage marker and warn. |
| Compaction succeeds | Report retained turns, index status and size, and removed citations if any. |
| `vcc_hybrid_recall` is not an active tool, as in a subagent with a tool allowlist | Leave the recall note out of the summary. |
| `/pi-vcc` is registered separately | Warn at session start. Uninstall the separate package. |
| Invalid `vccHybrid` settings | Warn at session start. |

## Implementation and trade-offs

The [benchmark adapter](../bench/hybrid-compaction.mjs) wraps the `pi-vcc` extension at runtime. The [installable extension](../extension/index.ts) is a separate implementation: it does not modify another installed extension or depend on `@sting8k/pi-vcc` at runtime. Its [vendored code](../extension/vcc/) derives from `pi-vcc` 0.12.0 ([MIT notice](../extension/vcc/LICENSE)) and supplies the boundary, summary and recall (`vccCompact`, `registerRecallTool`, `runRecallCommand`, `parseKeepAndPrompt`). It does not supply `pi-vcc`'s configuration, `/tree` summaries, resume automation, statistics or debug logging. [state.ts](../extension/state.ts) owns writer selection, prompts, storage and context insertion. The entry point owns commands, notifications and failure policy.

Writing the index is synchronous: the first answer after compaction sees the new state, at the expense of latency. In BEAM, which used the separate request, the writer input had a median of 112K tokens and a maximum of 283K; median output was 7.2K tokens and median writer time was 132 seconds. Changing the writer changes the measured configuration. Upstream `pi-vcc` changes are not picked up automatically.

## Verification

- **Unit tests** (`npm test`): [state tests](../test/state.test.mjs) use in-memory Pi sessions and a fake model to check writer selection, request shape, coverage after failure and context edits, focus, budget, splitting (including partial failures), 429 retries, usage, cancellation and context insertion. [Extension tests](../test/extension.test.mjs) check failure handling and notifications, settings and retry options, hooks, command and tool registration, exclusion of recall's own calls and source numbers after forking a branched session.
- **Request equality** (`node test/e2e/live-request.mjs`): runs Pi against a local stand-in for the Anthropic Messages endpoint, without credentials. It checks that the writer's live-conversation request has the agent's system prompt, tools and other fields and begins with the agent's messages, at a manual compaction and at compactions inside a run, and that the run continues afterwards. Set `PI_CLI_PATH` to check another Pi install. It is not part of `npm test`.
- **Bench equivalence**: [test/bench-equivalence.mjs](../test/bench-equivalence.mjs) replays branches immediately before stored compactions. It compares summary, boundary and details with the stored compaction, and the shared writer input, index format and answer context with the bench adapter using a fake model. Both use the separate request. It checks the extension-only `retained` field separately against the model-visible conversation text from the stored boundary onward. It also compares the tool definition and search, range, expansion and file-list results with `pi-vcc`. The current writer prompt is outside the equivalence check. The original session files are **not distributed**; the published result JSON cannot run this check.
- **Real-model end-to-end tests**: the [RPC harness](../test/e2e/) stages an installable package in an isolated Pi configuration. It disables skills, context files, prompt templates and MCP and sets a 45K-token compaction threshold. Runs use temporary working directories; scenario assertions and transcripts (including the index at each compaction) are both reviewed. The 11 scenarios cover compaction during a repository repair, changed requirements, standing instructions, contradictions, recalling details absent from the index, facts never mentioned, reopening a session, forking, automatic and manual compaction, long tool output and aborting compaction. The repair must actually compact during work. Terra passed 11/11; DeepSeek Flash and Claude Sonnet each passed scenarios 1, 2, 3 and 5 (4/4). Repeat checks passed for Terra 1, 7, 8 and 11 and Sonnet 1. These are recorded results, not tests invoked by `npm test`.
