/**
 * True when `next` repeats the provider request `last` and only adds to it:
 * every array of `last` (system blocks, tools, messages) is the start of the
 * same array in `next`, and every string both have is equal. Numbers and
 * objects such as the output limit or thinking settings are not compared;
 * they do not show whether another extension rewrote the conversation.
 */
export function extendsPayload(last: unknown, next: unknown): boolean {
  if (!isRecord(last) || !isRecord(next)) return false;
  for (const [key, value] of Object.entries(last)) {
    const other = next[key];
    if (Array.isArray(value)) {
      if (!Array.isArray(other) || other.length < value.length) return false;
      if (value.some((item, i) => canonical(item) !== canonical(other[i]))) return false;
    } else if (typeof value === "string" && typeof other === "string" && value !== other) {
      return false;
    }
  }
  return true;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
