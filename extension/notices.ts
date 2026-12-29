import type { AgentMessage } from "@earendil-works/pi-agent-core";

export function isViewOnly(details: unknown): boolean {
  return typeof details === "object" && details !== null && "viewOnly" in details && details.viewOnly === true;
}

export function forLiveWriter(message: AgentMessage): AgentMessage[] {
  if (message.role !== "custom") return [message];
  if (isViewOnly(message.details)) return [];
  const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
  return [{
    ...message,
    content: [
      { type: "text", text: `[Extension report ${JSON.stringify(message.customType)}; not from the user]\n` },
      ...content,
      { type: "text", text: "\n[End of extension report]" },
    ],
  }];
}
