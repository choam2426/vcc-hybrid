import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TextContent } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isNumberBlock } from "./refs";
import { buildGlobalIndexById } from "./vcc/core/global-indices";

type SessionView = Pick<ExtensionContext["sessionManager"], "getEntries" | "buildSessionProjection">;

/** The recall number of each message Pi sends, read from the projection it was built from. */
export interface MessageNumbers {
  of(message: AgentMessage): number | undefined;
}

/**
 * A projected message keyed by what context edits and other extensions leave
 * unchanged: a user message by its timestamp, a tool result by its call id.
 */
function keyOf(message: AgentMessage): string | undefined {
  if (message.role === "user") return `user:${message.timestamp}`;
  if (message.role === "toolResult") return `toolResult:${message.toolCallId}`;
  return undefined;
}

/** A key shared by two projected messages gives no number, so no message gets another's. */
export function messageNumbers(session: SessionView): MessageNumbers {
  const refs = buildGlobalIndexById(session.getEntries());
  const byKey = new Map<string, number | null>();
  for (const { sourceEntry, messages } of session.buildSessionProjection().entries) {
    const number = refs.get(sourceEntry.id);
    if (sourceEntry.type !== "message" || number === undefined) continue;
    for (const message of messages) {
      const key = keyOf(message);
      if (key) byKey.set(key, byKey.has(key) ? null : number);
    }
  }
  return {
    of: (message) => {
      const key = keyOf(message);
      return key === undefined ? undefined : (byKey.get(key) ?? undefined);
    },
  };
}

/**
 * `[#N]` appended as a text block of its own to each user and tool-result
 * message that has a number, so the text before it stays byte-identical.
 * A message saved by 0.2.0 already ends with that block and is left as it is.
 * A message whose key another message of the request shares gets no number.
 */
export function withNumbers(messages: AgentMessage[], numbers: MessageNumbers): AgentMessage[] {
  const seen = new Map<string, number>();
  for (const message of messages) {
    const key = keyOf(message);
    if (key) seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return messages.map((message) => {
    if (message.role !== "user" && message.role !== "toolResult") return message;
    const key = keyOf(message);
    const number = key && seen.get(key) === 1 ? numbers.of(message) : undefined;
    if (number === undefined) return message;
    const block: TextContent = { type: "text", text: `[#${number}]` };
    if (typeof message.content === "string") {
      return { ...message, content: [{ type: "text", text: message.content }, block] } as AgentMessage;
    }
    const last = message.content.at(-1);
    if (last && isNumberBlock(last) && last.type === "text" && last.text === block.text) return message;
    return { ...message, content: [...message.content, block] } as AgentMessage;
  });
}
