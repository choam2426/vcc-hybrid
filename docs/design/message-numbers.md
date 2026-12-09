# What the session file holds and what a request adds

Status: agreed, not implemented.

## Problem

`message_end` appends `[#N]` as a text block to user and tool-result messages, and Pi saves the replaced message. Everything that reads saved messages shows the number: the interactive transcript for restored messages (resume, reload, `/tree`, the rebuild after compaction), restored tool output, and export. Live messages do not show it, because Pi renders a user message at `message_start` and a tool result from `tool_execution_end`.

The state index has the opposite problem: it is in the session file only as `details.hybridMemory.text`, and a `context` handler inserts it into every request, so the file does not show what the model received.

## Decision

- The state index is content: it goes into the compaction entry's `summary`, after the VCC summary, under `[State Index] (as of #N; later messages are newer)`. Pi projects it with the summary; no handler inserts it.
- Message numbers are request-only: a `context_with_system` handler appends `[#N]` to user and tool-result messages. The session file keeps messages as sent by the user and tools.

After compaction a request is: system prompt and tools; the compaction summary (VCC summary, then the state index); the kept messages; the messages after the compaction. Every part except the `[#N]` blocks is in the session file.

## Constraints

- The writer cites `#N`, and the agent passes `#N` to `vcc_hybrid_recall`. Both need the number in every agent request, not only at compaction.
- The writer's live request repeats the agent's last request. A number in one and not the other changes the bytes after it and loses the provider cache.
- A message keeps one number for its lifetime: `buildGlobalIndexById(entries).get(entryId)`; forks keep inherited numbers through the `vcc-hybrid-refs` entry.
- Pi builds every request from `sessionManager.buildSessionProjection()`. Its `entries[i].sourceEntry` owns `entries[i].messages`; an entry contributes zero or more messages.
- A `context` handler that returns a changed list makes Pi fold mid-conversation system messages into one leading system message (`restoreSystemMessages` in Pi's `runner.js`). `context_with_system` output is sent as returned.
- pi-vcc builds the next summary from the previous one, and calibration reads the previous summary's length. Both must see the previous summary without its state index.

## Usage

```ts
// extension/index.ts
pi.on("context_with_system", (event, ctx) => ({
  messages: withNumbers(event.messages, messageNumbers(ctx.sessionManager)),
}));

// extension/state.ts, liveContext
const messages = convertToLlm(withNumbers(projection.messages, messageNumbers(session)));
```

## Sketch

```ts
// extension/numbers.ts

/** The recall number of each message Pi sends, read from the projection it was built from. */
export interface MessageNumbers {
  of(message: AgentMessage): number | undefined;
}

/**
 * Keys a projected user message by role and timestamp and a tool result by
 * toolCallId, which context edits and other extensions leave unchanged. A key
 * shared by two projected messages gives no number.
 */
export function messageNumbers(session: SessionView): MessageNumbers;

/** `[#N]` appended to each user and tool-result message that has a number and no number block yet. */
export function withNumbers(messages: AgentMessage[], numbers: MessageNumbers): AgentMessage[];

// extension/state.ts

/** The compaction summary with the state index under its heading. */
export function summaryWithState(summary: string, record: StateRecord): string;

/** The summary without the state index, for pi-vcc's merge and calibration. */
export function summaryWithoutState(summary: string): string;
```

## Changes

- Remove the `message_end` handler, `withNumber` and `withState`.
- `addState` writes the index into `summary`. When the write fails or no writer is selected, the previous index goes into the new summary.
- Sessions saved by 0.2.0 have no index in their summaries; the index returns to the context at their next compaction. A compaction Pi handles itself (pi-vcc threw, or an overflow or retry with too few messages) has no index until the next one.
- The writer's instruction finds the current index in the summary instead of a separate message.
- Keep `isNumberBlock`: sessions saved by 0.2.0 still hold number blocks, and summaries, recall and the writer's input leave them out.
- Update `docs/method.md`, both READMEs and `docs/charts/index-sources*.svg`.

## Tests

- A saved message has no number block; the request built for it does.
- The agent's request and the live request number the same messages alike, including after a context edit, a mid-conversation tool change, a fork, and two user messages with one timestamp (neither numbered).
- A message saved with a number block is not numbered twice.
- The next compaction's pi-vcc input and calibration do not contain the previous index.
- `test/e2e/live-request.mjs`: the live request extends the agent's request.
