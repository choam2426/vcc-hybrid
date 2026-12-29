# Design: keeping decisions traceable after compaction

After compaction, the agent needs to know **what still holds** and **where to check it**. Suppose the user says “Release on Friday” at #12, then “Move it to Monday. The audit won't be done in time” at #18. Searching for “Friday” can miss the reversal. A summary that lists both dates still leaves the agent to decide which one applies.

## What belongs in the next request?

Pi decides when to compact and keeps the session log. `vcc-hybrid` changes what the agent sees in place of older messages.

| Who | Reads | Produces |
|---|---|---|
| [Rule-based compactor](../extension/vcc/compact.ts) | Active branch and previous summary | A cut between older and retained messages, and a summary of earlier requests, file changes and other work |
| [Index writer](../extension/state.ts) | Previous index and conversation, including recent messages | A replacement state index with sources for each topic |
| Pi | Compaction result and session entries | The next request's conversation: summary, index, then retained and new messages |

Rules can extract requests without a model call. Connecting “it” to the release takes interpretation. The writer asks a model to replace the previous index so only one plan reads as current:

> Release — moved from Friday to Monday because the audit needs more time (#12, #18).

The model can miss a reversal. [Citation checks](../extension/refs.ts) can reject a nonexistent message number, but `Release on Friday (#12)` passes that check. If the exact wording matters, the agent can open #18 with `vcc_hybrid_recall`. If it doesn't know where to look, it can search for the missing evidence.

## How do references survive compaction?

**Save the index, not the labels.** Store the index in the compaction summary so the saved record shows what Pi passes on. Add [labels like `[#12]`](../extension/numbers.ts) only to requests. The writer and agent need the same numbers, but saving labels would change the transcript. Leave signed assistant content intact and ambiguous matches unnumbered.

**Number by session, interpret by branch.** If #18 belongs to a different branch, Monday doesn't supersede Friday here. Preserve inherited numbers when a fork copies only one path, even if that leaves gaps. Excluding a message from recall must neither shift later numbers nor expose its content through another lookup. See [recall and forks](method.md#recall-and-forks) and the [recall tests](../test/recall.test.mjs).

**Check who spoke.** Recall can show an extension notice under a neighboring message's number. That number tells the agent where to look, not who wrote the notice. Don't treat a notice announcing Monday as a user decision.

## When is an early index safe to use?

[Background compact](method.md#background-compact) can start the writer after a completed turn near Pi's compaction threshold. That head start lets work continue during the model call. It doesn't set the cut. Compaction may still wait for the writer, and even an unused write can cost money. Account for [time and cost](evaluation.md#measurement-units) separately.

Suppose the writer's snapshot ends at #16. Friday is correct **as of #16**. To use that index, the [compaction handler](../extension/index.ts) must [keep every message after #16](../test/compact.test.mjs), including the reversal at #18. It can keep earlier messages too. If the actual cut would remove any unread message, write at compaction instead.

Compaction can succeed even if the index update fails. Keep the previous index and its `coveredThrough` marker together. Advancing the marker to the cut would make the next writer skip the missed messages. When [catching up](../test/state.test.mjs), apply the branch's context edits even to messages Pi no longer includes: use replacements and leave removed text out.

## Extension independence

Users customize Pi and combine extensions in ways we can't predict. A local setup helps reproduce a problem; it isn't a requirement. Base changes on Pi's public APIs and observable behavior, not on extension, tool or provider names, private message formats, load order or local settings.

Use these design criteria when changing [the writer's request](method.md#the-writers-request):

- **Isolate the writer.** The live request aims to repeat the agent's system prompt, tools and messages before adding an indexing instruction. Keep that instruction out of the conversation. Leave the main agent and other extensions alone, even if changing them might improve prompt cache reuse. Treat transformations Pi doesn't expose as unknown; don't guess or replay them.
- **Distinguish missing evidence from a mismatch.** If Pi exposes enough to reconstruct the prefix and there's no observable change to it, a missing provider payload alone shouldn't prevent a background live request. The match is unverified. If the prefix can't be reproduced or a comparison shows a mismatch, don't use it. Even an observed match doesn't prove a cache hit.
- **Don't substitute a separate request while writing ahead.** That request describes which messages are leaving, but the cut isn't known yet.

Test with synthetic inputs that need no particular extension. Change a tool definition, withhold the payload, or replace a user instruction with an extension notice. The [mock endpoint](../test/e2e/live-request.mjs) illustrates how to compare requests and check that the agent continues working.
