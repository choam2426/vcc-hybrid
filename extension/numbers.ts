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
 * unchanged: a conversation turn by role and timestamp, a tool result by its call id.
 */
function keyOf(message: AgentMessage): string | undefined {
  if (message.role === "user" || message.role === "assistant") return `${message.role}:${message.timestamp}`;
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
 * Assistant references travel on the next user or tool result, never in signed
 * assistant content. The writer carries trailing references in its instruction.
 */
export function withNumbers(messages: AgentMessage[], numbers: MessageNumbers): { messages: AgentMessage[]; trailing: string } {
  const seen = new Map<string, number>();
  for (const message of messages) {
    const key = keyOf(message);
    if (key) seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const pending: string[] = [];
  const assistantRefs = () => pending.some((ref) => ref !== "?") ? `[preceding assistant: ${pending.join(", ")}]` : "";
  const numbered = messages.map((message) => {
    const key = keyOf(message);
    const number = key && seen.get(key) === 1 ? numbers.of(message) : undefined;
    if (message.role === "assistant") {
      pending.push(number === undefined ? "?" : `#${number}`);
      return message;
    }
    if (message.role !== "user" && message.role !== "toolResult") return message;
    const refs = assistantRefs();
    pending.length = 0;
    if (!refs && number === undefined) return message;
    const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : [...message.content];
    const last = content.at(-1);
    const own: TextContent | undefined = number === undefined ? undefined : { type: "text", text: `[#${number}]` };
    if (own && typeof message.content !== "string" && last?.type === "text" && isNumberBlock(last) && last.text === own.text) content.pop();
    if (refs) content.push({ type: "text", text: refs });
    if (own) content.push(own);
    return { ...message, content } as AgentMessage;
  });
  return { messages: numbered, trailing: assistantRefs() };
}
