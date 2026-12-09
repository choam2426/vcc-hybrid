import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

export const jiti = createJiti(import.meta.url);
const { withStateSummary } = await jiti.import("../extension/state.ts");

const zeroUsage = () => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

export function usage(input, output) {
  return { ...zeroUsage(), input, output, totalTokens: input + output };
}

let clock = 1;
/** Pi stamps each message with the time it was made, so no two user messages share one. */
export const user = (text) => ({ role: "user", content: text, timestamp: clock++ });
export const assistant = (text) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "test",
  provider: "test",
  model: "test",
  usage: zeroUsage(),
  stopReason: "stop",
  timestamp: 1,
});

/** An in-memory Pi session with `turns` user/assistant pairs. Returns the manager and the ids in order. */
export function session(turns, label = "turn") {
  const manager = SessionManager.inMemory("/tmp");
  const ids = [];
  for (let i = 0; i < turns; i++) {
    ids.push(manager.appendMessage(user(`${label} ${i} question about subject${i}`)));
    ids.push(manager.appendMessage(assistant(`${label} ${i} answer about subject${i}`)));
  }
  return { manager, ids };
}

export function appendTurns(manager, from, count, label = "turn") {
  const ids = [];
  for (let i = from; i < from + count; i++) {
    ids.push(manager.appendMessage(user(`${label} ${i} question about subject${i}`)));
    ids.push(manager.appendMessage(assistant(`${label} ${i} answer about subject${i}`)));
  }
  return ids;
}

export const model = (overrides = {}) => ({
  id: "writer",
  provider: "test",
  api: "test",
  contextWindow: 400_000,
  reasoning: true,
  ...overrides,
});

/**
 * A model registry whose streamSimple answers from `reply(context, call)`.
 * reply returns a string (text answer), an assistant-message object, or throws.
 */
export function registry(reply) {
  const calls = [];
  return {
    calls,
    streamSimple: (m, context, options) => {
      // The separate request is one JSON message; the live request ends with the instruction text.
      const last = context.messages.at(-1).content;
      const live = context.messages.length > 1 || !last.startsWith("{");
      const call = { model: m, context, options, live, input: live ? undefined : JSON.parse(last) };
      calls.push(call);
      return {
        result: async () => {
          // A provider reports its request body before sending; aborting there stops the request.
          await options?.onPayload?.({ messages: context.messages.map(({ role, content }) => ({ role, content })) });
          options?.signal?.throwIfAborted();
          const answer = await reply(call, calls.length);
          if (typeof answer !== "string") return answer;
          return { role: "assistant", stopReason: "stop", content: [{ type: "text", text: answer }], usage: usage(100, 10) };
        },
      };
    },
  };
}

export function writer(reg, overrides = {}) {
  return { model: model(), reasoning: undefined, retry: {}, modelRegistry: reg, ...overrides };
}

/** The base result vccCompact would return, cut at `firstKeptEntryId`. */
export const base = (firstKeptEntryId) => ({
  summary: "summary",
  firstKeptEntryId,
  tokensBefore: 1000,
  details: { compactor: "vcc-hybrid" },
});

/** Saves the compaction as the extension returns it to Pi: the index ends the summary. */
export function compactInto(manager, result) {
  const compaction = withStateSummary(result, result.details?.hybridMemory);
  manager.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore, compaction.details, true);
}
