import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";

type AgentMessage = SessionMessageEntry["message"];
type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;

/**
 * The result message of each tool call part. A result comes before the next
 * assistant message; past it, the same id belongs to a later call. A call
 * without a result (interrupted, or cut off) has no entry.
 */
export const resultsByCall = (messages: AgentMessage[]): Map<unknown, ToolResultMessage> => {
  const results = new Map<unknown, ToolResultMessage>();
  let open = new Map<string, unknown>();
  for (const msg of messages) {
    if (msg.role === "assistant") {
      open = new Map();
      if (!Array.isArray(msg.content)) continue;
      for (const part of msg.content) if (part.type === "toolCall") open.set(part.id, part);
    } else if (msg.role === "toolResult") {
      const part = open.get(msg.toolCallId);
      if (part && !results.has(part)) results.set(part, msg);
    }
  }
  return results;
};
