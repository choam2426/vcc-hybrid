/**
 * Compare the observed request prefix. Conversation arrays may grow, but
 * declarations must match in full, including their order and schemas.
 */
export function extendsPayload(last: unknown, next: unknown): boolean {
  if (!isRecord(last) || !isRecord(next)) return false;
  if (declarations(last) !== declarations(next)) return false;
  if (isRecord(last.context) && Array.isArray(last.context.messages)) {
    if (!isRecord(next.context) || !startsWith(next.context.messages, last.context.messages)) return false;
  }
  for (const [key, value] of Object.entries(last)) {
    if (key === "tools") continue;
    const other = next[key];
    if (Array.isArray(value)) {
      if (!startsWith(other, value)) return false;
    } else if (typeof value === "string" && typeof other === "string" && value !== other) {
      return false;
    }
  }
  return true;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function startsWith(next: unknown, last: unknown[]): boolean {
  return Array.isArray(next) && next.length >= last.length && last.every((item, i) => canonical(item) === canonical(next[i]));
}

function declarations(payload: Record<string, unknown>): string {
  const { tools, config, toolConfig, context } = payload;
  return JSON.stringify({
    tools: Array.isArray(tools) ? tools.map(withoutMarker) : tools,
    config: isRecord(config) ? config.tools : undefined,
    toolConfig: isRecord(toolConfig) ? toolConfig.tools : undefined,
    input: inlineTools(payload.input),
    messages: inlineTools(payload.messages),
    contextTools: isRecord(context) ? context.tools : undefined,
    context: isRecord(context) ? inlineTools(context.messages) : [],
  });
}

function withoutMarker(tool: unknown): unknown {
  if (!isRecord(tool) || !("cache_control" in tool)) return tool;
  const { cache_control, ...definition } = tool;
  return definition;
}

function inlineTools(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) return [];
  const changes: unknown[] = [];
  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (message.tools !== undefined) changes.push({ tools: message.tools });
    if (message.role !== "system") continue;
    const { toolsAdded, toolsRemoved, content } = message;
    if (toolsAdded || toolsRemoved) changes.push({ toolsAdded, toolsRemoved });
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === "tool_addition" || block?.type === "tool_removal") changes.push(withoutMarker(block));
      }
    }
  }
  return changes;
}

/**
 * Pi moves the cache marker to the newest message on every request, and sends
 * that message's string content as one text block to carry the marker.
 */
const canonical = (item: unknown): string =>
  JSON.stringify(item, (key, value) => {
    if (key === "cache_control") return undefined;
    if (key === "content" && typeof value === "string") return [{ type: "text", text: value }];
    return value;
  });
