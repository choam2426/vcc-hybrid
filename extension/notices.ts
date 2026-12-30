import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { withNumbers, type MessageNumbers } from "./numbers";

export function isViewOnly(details: unknown): boolean {
  return typeof details === "object" && details !== null && "viewOnly" in details && details.viewOnly === true;
}

type Source = number | "summary" | { extension: string };
const loneSurrogate = /\p{Surrogate}/u;
const marker = /\[\s*(?:#\d+\]|preceding assistant:|(?:end of )?extension report\b|context manager\]|state index\]|user\]|extension\])|source order for the preceding|\{\s*"extension"\s*:/i;

function sourceOrder(original: AgentMessage[], numbered: AgentMessage[], numbers: MessageNumbers): Source[] | undefined {
  const order: Source[] = [];
  for (const [i, message] of original.entries()) {
    if (message.role === "compactionSummary" || message.role === "branchSummary") {
      order.push("summary");
      continue;
    }
    if (message.role === "bashExecution" && !message.excludeFromContext) return undefined;
    if (message.role !== "user" && message.role !== "custom") continue;
    const { content } = message;
    const parts = typeof content === "string" ? [content] :
      content.every((part) => part.type === "text") ? content.map((part) => part.text) : undefined;
    if (!parts || parts.some((part) => loneSurrogate.test(part))) return undefined;
    const text = parts.join("");
    if (!text.trim() || marker.test(text)) return undefined;
    if (message.role === "custom") {
      if (!message.customType.trim() || loneSurrogate.test(message.customType) || marker.test(message.customType)) return undefined;
      order.push({ extension: message.customType });
    } else {
      const ref = numbers.of(message);
      const sent = numbered[i];
      const last = sent.role === "user" && Array.isArray(sent.content) ? sent.content.at(-1) : undefined;
      if (ref === undefined || last?.type !== "text" || last.text !== `[#${ref}]`) return undefined;
      order.push(ref);
    }
  }
  return order;
}

export function forLiveWriter(source: AgentMessage[], numbers: MessageNumbers) {
  const visible = source.filter((m) => m.role !== "custom" || !isViewOnly(m.details));
  const { messages, trailing } = withNumbers(visible, numbers);
  if (!visible.some((m) => m.role === "custom")) return { messages, trailing };
  const order = sourceOrder(visible, messages, numbers);
  return { messages: order ? messages : messages.map(labelReport), trailing, order };
}

function labelReport(message: AgentMessage): AgentMessage {
  if (message.role !== "custom") return message;
  const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
  return {
    ...message,
    content: [
      { type: "text", text: `[Extension report ${JSON.stringify(message.customType)}; not from the user]\n` },
      ...content,
      { type: "text", text: "\n[End of extension report]" },
    ],
  };
}
