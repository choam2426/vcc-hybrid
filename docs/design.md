# Design: keeping decisions traceable after compaction

After compaction, the agent needs to know **what still holds** and **where to check it**. Suppose the user says “Release on Friday” at #12, then “Move it to Monday. The audit won't be done in time” at #18. Searching for “Friday” can miss the reversal. A summary that lists both dates still leaves the agent to decide which one applies.

Even a perfect search can't help if the agent never thinks to look. In [CompactBench Practice](../results/compactbench-practice/README.md#what-the-sessions-showed), default `pi-vcc` sometimes answered “not stated” without consulting the source. The state index puts the current answer and a way to check it in front of the agent. It isn't a substitute for the session log.

Use this guide to judge proposed changes. The design criteria are not guarantees about every release. See [Method](method.md) for how the extension works on `main` and [Evaluation](evaluation.md) for what the benchmarks measure.

## What belongs in the next request?

Pi decides when to compact and keeps the session log. `vcc-hybrid` changes what the agent sees in place of older messages.

| Who | Reads | Produces |
|---|---|---|
| [Rule-based compactor](../extension/vcc/compact.ts) | Active branch and previous summary | A cut between older and retained messages, and a summary of earlier requests, file changes and other work |
| [Index writer](../extension/state.ts) | Previous index and conversation, including recent messages | A replacement state index with sources for each topic |
| Pi | Compaction result and session entries | The next request's conversation: summary, index, then retained and new messages |

Rules can extract requests without a model call. Connecting “it” to the release takes interpretation. The writer asks a model to rewrite the index rather than append another plan. It reads the retained conversation too: even if the cut falls between #12 and #18, Monday is already the current decision when both messages are available to the writer.

> Release — moved from Friday to Monday because the audit needs more time (#12, #18).

The model can miss a reversal. [Citation checks](../extension/refs.ts) can reject a nonexistent message number, but `Release on Friday (#12)` passes that check. If the exact wording matters, the agent can open #18 with `vcc_hybrid_recall`. If it doesn't know where to look, it can search for the missing evidence.

## How do references survive compaction?

**Save the index, not the labels.** Store the index in the compaction summary so the saved record shows what Pi passes on. Add [labels like `[#12]`](../extension/numbers.ts) only to requests. The writer and agent need the same numbers, but saving labels would change the transcript. Leave signed assistant content intact and ambiguous matches unnumbered.

**Number by session, interpret by branch.** If #18 belongs to a different branch, Monday doesn't supersede Friday here. Preserve inherited numbers when a fork copies only one path, even if that leaves gaps. Excluding a message from recall must neither shift later numbers nor expose its content through another lookup. See [recall and forks](method.md#recall-and-forks) and the [recall tests](../test/recall.test.mjs).

**Check who spoke.** Recall can show an extension notice under a neighboring message's number. That number tells the agent where to look, not who wrote the notice. Don't treat a notice announcing Monday as a user decision. In a live write, identify [plain reports in the final instruction](method.md#extension-reports) so their text can stay in place. When the order is ambiguous, keep explicit labels around the reports even if that prevents prefix reuse.

## When is an early index safe to use?

[Background compact](method.md#background-compact) can start the writer after a completed turn near Pi's compaction threshold. That head start lets work continue during the model call. It doesn't set the cut. Compaction may still wait for the writer, and even an unused write can cost money. Account for [time and cost](evaluation.md#measurement-units) separately.

Suppose the writer's snapshot ends at #16. Friday is correct **as of #16**. To use that index, the [compaction handler](../extension/index.ts) must [keep every message after #16](../test/extension.test.mjs), including the reversal at #18. This can leave more context than the usual retention target. If the actual cut would remove any unread message, discard the early result and write at compaction instead.

Compaction can succeed even if the index update fails. Keep the previous index and its `coveredThrough` marker together. Advancing the marker to the cut would make the next writer skip the missed messages. When [catching up](../test/state.test.mjs), apply the branch's context edits even to messages Pi no longer includes: use replacements and leave removed text out.

## Extension independence

Users customize Pi and combine extensions in ways we can't predict. A local setup helps reproduce a problem; it isn't a requirement. Base changes on Pi's public APIs and observable behavior, not on extension, tool or provider names, private message formats, load order or local settings.

The writer uses the [session model](method.md#writer-model-and-limits) so the provider can reuse the agent's prompt cache. This rules out choosing a cheaper model just for indexing. Cache reuse is an optimization, not a condition for a usable index.

The [Claude Bridge background writer](method.md#claude-bridge-background-writes) is one exception. Rebuilding a Claude Code session can change the prompt prefix, but reusing the agent's session id can send the indexing instruction to a pending tool call. The writer can give a new id the checked parent state and let a supported Bridge version fork or build a separate tool-turn recording. This assumes the same Claude profile, account and organization throughout the session. Authorization stays with Bridge and Claude Code. This depends on private Bridge state, file formats and CLI behavior. Keep those dependencies in [extension/bridge](../extension/bridge/), never point a writable session at the original, and keep the ordinary live request if the checks fail. No other provider needs Bridge installed.

Use these design criteria when changing [the writer's request](method.md#the-writers-request):

- **Isolate the writer.** The live request aims to repeat the agent's system prompt, tools and messages before adding an indexing instruction. Keep that instruction out of the conversation. Leave the main agent and other extensions alone, even if changing them might improve prompt cache reuse. Treat transformations Pi doesn't expose as unknown; don't guess or replay them.
- **Use Pi's session for background writes.** Apply the edits, deletions and tool visibility rules in effect when the write starts. Keep extension reports distinct from user messages. Don't cancel an eligible background write because the provider reports a different prefix or doesn't report one. A match doesn't prove cache reuse. A difference may cost more, and text another extension masks only on the agent's outgoing request can still reach the writer.
- **Wait for the cut before using a separate request.** Skip the early write if the writer can't determine which tool declarations to show. At compaction a reported prefix mismatch still rules out the live request. The writer can then send the previous index, the messages leaving the context and those staying in it as a separate request. Only then does it know which messages belong in each group.

Test with synthetic inputs that need no particular extension. The [mock endpoint](../test/e2e/live-request.mjs) illustrates how to compare requests and check that the agent continues working.

| Change one input | Expected result |
|---|---|
| Change a visible tool's definition in the session after the agent's request. | Skip the background write if the tool history no longer matches. |
| Change a tool only in the reported agent payload. | Continue the background write with Pi's visible declarations. At compaction, a foreground live request with that mismatch switches to the separate request. |
| Withhold the provider payload but keep the initial tool visibility information and all observable inputs unchanged. | Allow an otherwise eligible live write. Treat the match as unverified. |
| Wrap a report in extra text only on the agent's request. | Keep the session text. Even an observed wrapper can be removed before the agent's request is sent. |
| Replace the user's “Move it to Monday” with the same words in an extension notice. | Preserve the notice's origin. It no longer establishes that the user approved Monday. |
