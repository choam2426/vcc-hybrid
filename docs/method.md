# Method

`vcc-hybrid` compacts a conversation into two views: a rule-based summary, produced by `pi-vcc`, and a **state index** written by a model. The summary tells the model what was discussed; the index records what holds now and which source message supports it. A line might read `Release date — moved to Monday; Friday plan cancelled (#412)`. Recent conversation stays uncompacted, and older messages remain available through recall. This document describes the extension on `main`. The benchmark adapter uses the v0.1.0 index prompt.

## One compaction

1. The compactor selects the boundary and summarizes the older messages without calling a model. Smart tail retention is on. The summary labels extension reports separately from user messages, leaves out view-only reports and does not track commands.
2. The writer rewrites the index, one line per topic, with source message numbers (`#N`). Both requests ask for a [complete index within 32,000 UTF-16 code units](#writer-model-and-limits), with standing decisions, approval conditions and their sources first. Each line states its subject as of the latest message and may cite messages that stay in the context. When a decision depends on a proposal, the writer is asked to cite both sources together and record the agreed scope, conditions and stated rationale. It preserves standing decisions and constraints, plus objectives, verified changes and dead ends when supported by the sources, and records a plan as what was planned at the cited message. Text after `/compact` other than `keep:N` becomes the writer's focus. The writer gets one of two requests, described under [The writer's request](#the-writers-request).
3. Code checks the citations. A quotation in a citation list, `(#12, "words copied from a message")`, is replaced with the number of the message that contains those words, or removed when none does. If the same words appear in an extension report in the writer input, the code drops the quotation rather than attributing it to a numbered message. A parenthesized list made only of message numbers is rewritten to `(#1, #4~#6)`, including lists written as `(refs 1, 4~6)`. Numbers that are not messages of the session are removed, and a list left empty is dropped. Numbers elsewhere in a line are not touched.
4. Pi stores the result with the compaction entry. `details.hybridMemory.written` records the model that answered, the time the requests took, which request answered and why the live conversation was not used, and how many citations were removed or span more than five messages. The index ends the compaction summary, under `[State Index]`, so the session file holds the summary and the index the model reads. When the write fails or no session model is selected, the previous index ends the new summary instead. Before pi-vcc builds the next summary from this one, the extension removes the index, which the next one replaces. The model can use both before deciding whether to recall the source.

The latest usable index comes from a `vcc-hybrid` compaction with `details.hybridMemory` on the branch. Its `coveredThrough` marker identifies the start of the next update; the end is just before the new compaction boundary. A failed write or a compaction handled by Pi need not leave a permanent gap. For messages no longer projected by Pi, the writer applies the branch's `context_edit` entries so removed or replaced content stays that way.

## Background compact

Background compact prepares the state index without replacing any messages in the active context. After each assistant response and its tool results are saved, the extension checks the context size. Within 30K tokens of Pi's compaction threshold (or 15% of the context window, if that is smaller) it starts the writer in the background on the conversation as it stands, with the live-conversation request. The agent keeps working. When compaction arrives it takes that index, waiting if the write is still running, and keeps every message after the last one the index read, however many there are. When the last message it read has a number, the index is shown under `[State Index] (as of #N; later messages are newer)`. An unnumbered handoff can advance coverage without supplying an `as of` number.

Background compact does not start when the live-conversation request cannot be used, or after a reply that the output limit cut off, which Pi drops before it compacts.

After a failure, the next eligible turn can start one more background write with the live conversation. The writer runs at compaction instead when:

- background compact did not start, or no attempt succeeded;
- `/compact` is given a focus;
- a context edit replaces or removes an extension report the writer already read (`stale`);
- the cut removes messages the index has not read, as `/compact keep:N` and an overflow can (`not-kept`).

A model change, a move to another branch with `/tree` and a compaction each discard the index from background compact and stop a write that is running. `details.hybridMemory.written` records `ahead`, or the reason as `notAhead`. For example, `notAhead: "failed"` means a background job failed or was rejected. It doesn't identify the cause or count attempts. A separate request with `reason: "no-room"` describes the space left **at compaction**, not why the background job failed.

## The writer's request

**The live conversation.** The writer tries to repeat the agent's next request with the same system prompt, tools, messages, session model and thinking level. It adds one user message with the instructions. The previous index is already in that conversation, at the end of the summary. When the latest summary does not end with it, as in sessions saved by 0.2.0 or after a compaction Pi handled itself, the instruction includes it as text. The instruction names the first message number that stays in the context, and includes as text any messages that left the context before an index covered them. A matching prefix lets the provider read the session's prompt cache. Nothing from the request is saved to the session.

The writer uses Pi's session with edits and deletions applied when the write starts. It doesn't replay transformations made only to the agent's outgoing request. **Text masked only on that request can still be sent in a background write or a separate request at compaction.**

Pi saves active tools even when it hides their declarations from the model. At the first request of a run, the extension reads the selected and hidden names from Pi's prompt options. It filters both additions and removals throughout the writer's copy of the conversation, without changing which tools the agent can call. The writer skips the live request if the run's tool information is missing (for example, immediately after reopening a session), if it observes a change in the active tools or definitions during the run, or if an extension forces a system prompt that makes Pi merge the tool history into one message.

When the provider reports both payloads, the writer compares the agent's last request with its own. The check allows additional messages but requires the same ordered tool definitions. **Background writes still proceed if the comparison fails**, even for a difference in tools or message content. A foreground live write at compaction still stops on a mismatch and switches to the separate request with `prefix-differs`.

For a successful live write, `details.hybridMemory.written.prefix` is `matched` if the observed payloads passed the check, or `unverified` if either payload was unavailable or the background comparison raised an error. Any observed mismatch in a successful background attempt takes precedence: the writer omits `prefix` even if a later report matches. These observations describe the successful attempt only. They don't prove a cache hit or identical inputs. The writer can miss a change in visibility alone during a run, and another extension can rewrite the request after the check.

A background request that would have stopped before transmission can now incur a charge, even if the index goes unused. This doesn't add a retry or a separate request to background compact. `written.ms` measures writing time, not time saved. The compaction's `usage` includes what the provider reported for unused attempts too.

The request carries the session id for cache routing, without advancing the session's server-side thread. While the agent is working, a provider registered by an extension gets no session id, because it may tie the id to the run in progress. The [Claude Bridge exception](#claude-bridge-background-writes) uses a new id, never the agent's. A reply that calls a tool, or that has no index line, is discarded.

**The separate request.** The writer receives a system prompt and one JSON message: the previous index, the messages newly covered by this compaction, and the conversation that stays, with source numbers where available. It does not see the rule-based summary. This request is sent uncached. It is used when:

- the context overflowed, or fewer than 24K tokens of the context window are free;
- `images.blockImages` is set, so the agent's requests differ from the saved conversation;
- the live request did not extend the agent's last request, failed, or was answered with a tool call or with text that has no index line. It is not sent after a timeout or an exhausted quota, which it would meet again, and never for background compact, whose messages are not leaving yet.

### Extension reports

Pi presents custom messages and summaries to the model in the user role. For plain text reports, the live writer leaves the conversation intact and puts the sources in order in its final instruction. For example, `[0,{"extension":"build"},1]` means user #0, one unnumbered build report, then user #1. Only the numbered messages establish what the user approved or reversed, even if the report repeats the same words. Each report gets its own entry, without copying its text. `"summary"` marks a Pi compaction or branch summary. Tool results and the writing instruction aren't part of the list.

If the writer can't reliably pair the entries with messages, it labels each report inline instead, marking both ends and naming its `customType`. Examples include an unnumbered user, visible shell output, images in user messages or reports, empty reports and text that resembles a source marker. Shell output excluded from the context doesn't count. With no visible reports the writer adds no source list.

Another extension can wrap a report only in the agent's request. The writer uses the session text, not those additions. Even if the writer observes them, a later handler can remove them before transmission. If the reported requests differ, the background write continues; a foreground live write switches to the separate request.

In `newlyCompacted`, `retained` and the earlier messages supplied after a missed write, reports have `role: "extension"`, a `customType` and text, but no `ref`. Both prompts tell the writer to attribute results to the extension, not to treat them as user instructions or approvals. In a new rule-based summary, reports appear under `[extension]` without a citation.

`vcc-hybrid` treats `details.viewOnly === true` on a custom message as a request to omit it from the writer, new summaries and recall. This is a convention of this extension, not a Pi standard. `display: false` alone hides a message from the UI, not the model. The extension does not rewrite existing summaries or session files.

## Recent conversation left uncompacted

The extension normally retains whole user turns. Its thresholds scale with Pi's `compaction.keepRecentTokens`, including model overrides. If the last user turn is no larger than one quarter of that setting, the compactor adds turns up to five quarters. If the retained turns exceed 2.5 times that upper threshold, it cuts back to the upper threshold. At Pi's default of 20K tokens, these thresholds are **5K, 25K and 62.5K**. Because it keeps whole turns, the retained part can exceed `keepRecentTokens`. An explicit `/compact keep:N` retains the last N user turns without this automatic adjustment.

Pi checks its own `keepRecentTokens` boundary *before* dispatching manual `/compact`. If even the previously retained turns plus subsequent messages are too short, Pi never calls the extension. It reports “Already compacted” if the last entry was a compaction, otherwise “Nothing to compact”.

## Message numbers in the conversation

User messages and tool results end with their own recall number, `[#N]`. The next user message or tool result after an assistant turn also carries `[preceding assistant: #M]` before its own number. This keeps the assistant's signed content intact. Consecutive assistant turns are listed in order. If the conversation ends with an assistant turn, the live writer's instruction carries its number. These labels exist only in requests, not in the session file or transcript.

The extension adds the blocks in a `context_with_system` handler. A `context` handler that changes the message list makes Pi fold mid-conversation system messages into the first one; `context_with_system` output is sent as returned. It finds each message's session entry in Pi's projection, by role and timestamp for user and assistant messages and by call id for a tool result, which context edits leave unchanged. Ambiguous matches get no number. The live writer uses the same projection and numbers, with [extension reports](#extension-reports) identified in the instruction, labeled inline or omitted as described above.

Sessions saved by 0.2.0 hold the blocks in the file. Such a message is not numbered again, and the summary, recall output and the writer's input leave the block out. Their compaction summaries have no index; the index returns to the context at their next compaction.

## Recall and forks

Use `/vcc-hybrid state` to inspect the index and `/vcc-hybrid recall <query>` to search the source yourself. The model uses `vcc_hybrid_recall`: answer from visible evidence if it settles the question; if a missing detail could change the answer and a source number is known, expand that message; otherwise search for the missing or conflicting evidence. Search excludes calls to the recall tool itself under both its installed name and the bench name `vcc_recall`. Merging summaries also strips stale recall instructions referring to the other name.

`#N` refers to a message's ordinal in the session file. Pi copies only the active branch to a fork, which can change ordinals when other branches exist. At fork startup the extension records the original ordinals in a `vcc-hybrid-refs` entry **only if they changed**. Compaction and recall both use this mapping, and new messages count from the next number in the original file. A fork made before the extension was installed does not have this mapping.

A message another extension added, such as a background job result, has no number of its own. Recall shows it under the number of the message it came after, or of the first one after it when it opens the session. That number locates the report for lookup; it does not identify its author. View-only reports are excluded from both search and direct lookup without renumbering later messages.

## Writer model and limits

The writer is the session model at the session's thinking level, as in the benchmarks. Another model could not read the session's prompt cache, so there is no setting for it. The `vccHybrid.model` and `vccHybrid.thinking` settings of v0.1 are not read; the extension warns at session start when they are present. Only `timeoutMs`, `maxRetries` and `maxRetryDelayMs` from Pi's `retry.provider` settings are forwarded.

A request has a 600-second timeout and allows two retries on transient HTTP 429 errors. Writer usage counts toward Pi's compaction cost, including failed responses and background compact results that were not used.

An answer is taken as an index only if it has a line that starts with `- `; what comes before the first such line is left out. `NONE` leaves the index as it is. Any other answer fails the write, so it cannot replace an index. The coverage marker moves only when a write answered, and the next write reads again what a failed one did not record. Waiting ends on timeout or cancellation even if the provider ignores the abort signal.

The separate request omits the agent's `thinking` blocks. A live request can include them, depending on how Pi and the provider convert the conversation.

**Index length.** The writer gets a 32,000-unit limit for the entire replacement index. To allow for small overruns, the extension keeps up to 35,000 units after checking citations. Both limits count UTF-16 code units (JavaScript string length), including line breaks. If the index is longer, the extension drops whole items from the end. An item starts with `- ` at the beginning of a line and includes any continuation lines.

If even the first item exceeds 35,000 units, the write fails with `model-response`. The extension keeps the previous index and coverage marker rather than saving a fragment or skipping ahead to shorter items. There is no extra request for length alone. The usual [background retry](#background-compact) still applies.

The provider reports usage for the response, not a token count for the text that survives citation checks and trimming. The same number of characters can take very different numbers of tokens in English, Korean and code. Without a reliable count for the saved index, the extension uses string length directly rather than converting it to tokens.

## Failure handling and notifications

| Event | Result |
|---|---|
| Summary generation throws | Warn and let Pi perform its default compaction. If Pi copies the previous summary and appends to it, the previous index is no longer at the end, and the next compaction by the extension keeps it beside the new one. |
| Nothing or too little to compact | On overflow or retry, defer to Pi, with the same effect on the previous index; otherwise warn and cancel. |
| User aborts | Cancel compaction. |
| No session model is selected | Compact with the `pi-vcc` summary only and warn. |
| Live-conversation request is unavailable or fails before citation checks at compaction | Send the [separate request](#the-writers-request) and record the reason, except on timeout or exhausted quota. |
| Live-conversation request cannot be used or fails during background compact | If no retry succeeds, write the index at compaction. |
| Index update fails | Keep the previous index and coverage marker and warn. |
| Compaction succeeds | Report retained turns and their estimated tokens, index status and line count, and removed citations if any. |
| `vcc_hybrid_recall` is not an active tool, as in a subagent with a tool allowlist | Leave the recall note out of the summary. |
| `/pi-vcc` is registered separately | Warn at session start. Uninstall the separate package. |
| `vccHybrid` settings are present | Warn at session start that they are not used. |

## Implementation and trade-offs

The [benchmark adapter](../bench/hybrid-compaction.mjs) wraps `pi-vcc` 0.12.0 at runtime, matching the version used for the published measurements. The [installable extension](../extension/index.ts) is a separate implementation: it does not modify another installed extension or depend on `@sting8k/pi-vcc` at runtime. Its [vendored code](../extension/vcc/) derives from [`pi-vcc` 0.13.2](https://github.com/sting8k/pi-vcc/tree/v0.13.2) ([MIT notice](../extension/vcc/LICENSE)) and supplies the boundary, summary and recall (`vccCompact`, `registerRecallTool`, `runRecallCommand`, `parseKeepAndPrompt`). It does not supply `pi-vcc`'s configuration, `/tree` summaries, resume automation, statistics or debug logging. [state.ts](../extension/state.ts) owns writer selection, prompts and storage, including the index in the summary. [numbers.ts](../extension/numbers.ts) adds message numbers to requests. The entry point owns commands, notifications and failure policy.

With background compact, a ready index needs no further model call at compaction. Otherwise compaction waits for the writer or generates the index itself. An index from background compact describes the conversation up to the message it read; the messages after it stay in the context. In BEAM, which used the separate request at compaction, the writer input had a median of 112K tokens and a maximum of 283K; median output was 7.2K tokens and median writer time was 132 seconds. The benchmarks have not been re-run with the live-conversation request or with background compact. Upstream `pi-vcc` changes are not picked up automatically.

## Provider notes

The live-conversation request behaves differently by provider.

| Provider | Background compact request | Cache |
|---|---|---|
| Anthropic (direct) | Independent request with `disableContinuation: true`, so the session's thread state is untouched | Read up to the previous turn |
| OpenAI (`openai-responses`) | Independent request with the same `sessionId`, so the same `prompt_cache_key` | Read, as measured below |
| OpenAI Codex (`openai-codex-responses`) | Same `sessionId`. Whether a concurrent request shares the session websocket is not verified | Not measured |
| `pi-claude-bridge` | A writer-only session when the checks below pass; otherwise no `sessionId`, so Bridge imports the conversation into a new session | A matching recording can preserve more of the prefix; not a guarantee of cache hits or lower latency |

### Claude Bridge background writes

The background writer can reuse a recorded prefix with the original [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) **0.13.3 or 0.13.4** installed as `npm:pi-claude-bridge` in Pi's user packages. An exact pin must match the installation. Other versions still work through the ordinary live request. The writer checks the current model, provider registration, working directory, Bridge's in-memory state and the bundled Claude Code executable. Other package specifiers, a project-local installation or a visible conflict disable branching. Modified packages, same-id distributions and nonstandard loading are unsupported. These checks can't detect a host silently substituting an indistinguishable copy.

**Keep the same Claude profile, account and organization throughout the session.** Bridge and Claude Code handle authorization. The writer doesn't detect account switches or infer permission from the profile directory. It leaves `session-owner` and `credential_org` records in place for Bridge. The saved prefix may contain one organization attachment and one owner record. Two owner records are also eligible if both precede the first reply and match in full. Explicit restrictions, conflicting organization IDs or extra rendering fields on these records rule out branching.

Each attempt uses a fresh Pi id, never the agent's. After a reply, Bridge asks the SDK to fork from the original recording. A `prompt_snapshot` attached directly to the last saved reply can be the fork point if its system prompt matches the previous snapshot and its tool declarations match the current request. The reply still marks the last saved message. When tool results are ready, Bridge instead writes the prefix and the current tool turn into a new recording and resumes that file. Neither path requires vcc-hybrid to copy the recording first. The writer uses the existing provider without loading another extension or switching Pi sessions.

The writer checks a linear recording against its live input, including the system prompt, saved message digests and available tool snapshots. Each saved message must have its own record. For an unfinished tool turn, the next user message and the assistant's tool calls must already be recorded and match in order. If the call hasn't reached disk yet, the writer falls back rather than waiting. It accepts equivalent newline-joined user text. A single tool call in one assistant record can qualify. Parallel calls split across assistant records cannot, even if they share a message id. Images, other split replies, missing or reordered results, and ambiguous trailing records also disable branching.

New ownership or organization information after the saved reply rules out branching. When resuming for a single tool call, the CLI can repeat the owner after the verified snapshot and before the current user message. The writer accepts one such row only if it matches both earlier owner records in full. Bridge retains those two records in the new prefix.

After Pi prepares authentication, the writer checks the parent state and file again. If they changed, it drops that preparation before provider dispatch and prepares the ordinary live request instead. This doesn't lock the parent file. Concurrent external edits to the recording are unsupported.

If a check fails, the writer sends the ordinary live request without a session id. It also uses that path when its instruction includes the previous index itself or messages missed by an earlier index. Bridge retains the latest prompt per id in memory, so these larger instructions would accumulate for the life of the process. A first write and an index already in the summary are eligible. Branching doesn't add a model call or change retries, the cut or coverage.

A writer recording can contain the conversation. Canceling the wait for an index doesn't stop the write. Canceling the write signals the provider, but neither an abort nor a saved pointer proves that the CLI has closed its files. Cleanup requires the single bundled process to close and the request to settle. The new target, writer pointer, in-memory state and recorded instruction must agree. A later session start in the same project can recheck unchanged files only if ownership and closure were already confirmed. Interrupted or ambiguous jobs and older unverified records can remain indefinitely. A failed attempt without a saved pointer can also leave a copy of the parent's message digests and record ids in memory until Pi exits.

**What was checked.** With Pi 1.12.0, original Bridge 0.13.3 and 0.13.4 and the bundled Claude Code CLI, a local mock server received both kinds of writer requests. We checked the system prompt, tool declaration, conversation, tool result where applicable, and a single indexing instruction. The parent resumed and the writer files were reclaimed. The [automated fixtures](../test/bridge.test.mjs) use a Bridge double and a Node child to check fallback, cancellation and cleanup, including refusal to reclaim a fork at the wrong record. The CLI runs used invented data and no real login. They don't establish cache hits or savings. Windows CLI cancellation hasn't been verified on Windows.

### Provider measurements

Measured with the writer running at compaction:

- **Request equality.** [test/e2e/live-request.mjs](../test/e2e/live-request.mjs) runs Pi against a local stand-in for the Anthropic Messages endpoint. The writer's request had the same system prompt, tools and other fields as the agent's last request, and its messages began with that request's messages, at a manual compaction and at four compactions inside one run. It passes on Pi 1.6.0 and 1.8.0. Cache reads against the real Anthropic endpoint are not measured.
- **`pi-claude-bridge`, idle, with the session id** (Sonnet, manual `/compact`): 4.1 seconds; 11.2K of 13.0K input tokens read from cache. The next turn answered from the summary and index.
- **`pi-claude-bridge`, working, without the session id** (Sonnet, three compactions inside one six-command run): 4.5–5.4 seconds each; 0–3.4K of about 16K input tokens read from cache. The agent finished the run correctly. Each write leaves one Claude Code session file, as each compaction already does.

Background compact measurements (before writer-only Bridge sessions):

- **Stand-in endpoint.** The same test runs a third session with a 40K window. Four compactions each used an index from background compact and kept everything after the last message the index read. It passes on Pi 1.6.0 and 1.8.0.
- **OpenAI, working** (`openai-responses`; six runs of GPT-6.1 Terra and one of GPT-6 Luna on the same twelve-command task, compacting at 50K tokens; 14 compactions): every compaction used an index from background compact, from the live-conversation request, and every run finished all twelve commands. Writes took 3.2–7.9 seconds and read 72–98% of their input from cache. The agent's own requests kept reading the cache while a write ran.
- **`pi-claude-bridge`, working** (Sonnet, twelve-command runs that compact at 50–80K tokens; nine runs, 19 compactions): every compaction used an index from background compact. Writes took 4.3–9.4 seconds. All but two read 3.4–11.2K tokens from cache, and most wrote 22.8–55.4K to it. Six runs finished all twelve commands. Three ended early, after a compaction, with a reply that announced the next command without calling it. One of five runs of the earlier `main` (`e70c5c5`, the writer at compaction) ended early in the same way. The cause is in how `pi-claude-bridge` 0.13.2 continues a run after a compaction, not in the index: it starts a new Claude Code query that resumes a rewritten transcript, and Claude Code 2.1.321 sometimes sends that query's first request before it has received the tools and Pi's system prompt. In 51 captured queries, 9 of the 45 that resumed a transcript went out without Pi's system prompt and one of those also without tools, which ended its run; none of the 6 that started from a prompt did. A write sent this way cannot read the session's cache. The bridge's `main` after 0.13.2 (commit `215d6f14`) makes Claude Code wait for both: in eight runs on it (31 compactions, 72 captured queries) every query's first request carried the tools and Pi's system prompt, and every run finished all twelve commands. The cache reads did not change: each write read 11.2K tokens, the system prompt and tools, and wrote 23–45K, because the transcript the bridge rebuilds for the write renders tool results as one string where the agent's running query sends them as text blocks.

## Verification

- **Unit tests** (`npm test`): [state tests](../test/state.test.mjs) use in-memory Pi sessions and a fake model to check the writer's model, request shape, coverage after failure and context edits, answers that are not an index, focus, budget, 429 retries, usage, cancellation and the index at the end of the summary. [Ahead tests](../test/ahead.test.mjs) and [compact tests](../test/compact.test.mjs) check background compact and the cut that keeps what it has not read. [Extension tests](../test/extension.test.mjs) check failure handling and notifications, settings and retry options, hooks, command and tool registration, exclusion of recall's own calls and source numbers after forking a branched session. [Recall tests](../test/recall.test.mjs) check search in Korean, scripts and messages other extensions added.
- **Request equality** (`node test/e2e/live-request.mjs`): runs Pi against a local stand-in for the Anthropic Messages endpoint, without credentials. It checks that the writer's live-conversation request has the agent's system prompt, tools and other fields and begins with the agent's messages, at a manual compaction and at compactions inside a run, and that the run continues afterwards. The test hides declarations in the middle and at the end of Pi's active list and changes a visible tool's description. The extension tests also check the writer's input when the provider reports no payload. Set `PI_CLI_PATH` to check another Pi install. It is not part of `npm test`.
- **Bench equivalence**: [test/bench-equivalence.mjs](../test/bench-equivalence.mjs) replays branches immediately before stored compactions. It compares summary, boundary and details with the stored compaction, and the shared writer input and index format with the bench adapter using a fake model. The adapter inserts the index as v0.1.0 did, as a separate `[Evidence Index]` message after the summary, so the answer context is not compared. Both use the separate request. The check requires `budgetTokens` (8,000) and `indexTokens` (index length divided by four, rounded up) only on the adapter side. It checks the extension-only `retained` field against the model-visible conversation text from the stored boundary onward. All other input fields must match exactly. It also compares the tool definition and search, range, expansion and file-list results with `pi-vcc`. The current writer prompt is outside the equivalence check. The original session files are **not distributed**; the published result JSON cannot run this check.
- **Real-model end-to-end tests**: the [RPC harness](../test/e2e/) stages an installable package in an isolated Pi configuration. It disables skills, context files, prompt templates and MCP and sets a 45K-token compaction threshold. Runs use temporary working directories; scenario assertions and transcripts (including the index at each compaction) are both reviewed. The 11 scenarios cover compaction during a repository repair, changed requirements, standing instructions, contradictions, recalling details absent from the index, facts never mentioned, reopening a session, forking, automatic and manual compaction, long tool output and aborting compaction. The repair must actually compact during work. Terra passed 11/11; DeepSeek Flash and Claude Sonnet each passed scenarios 1, 2, 3 and 5 (4/4). Repeat checks passed for Terra 1, 7, 8 and 11 and Sonnet 1. These are recorded results, not tests invoked by `npm test`.
