import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";

/** Conversion-visible digest for the validated text and tool subset, not a hash of the JSONL.
 * https://github.com/elidickinson/pi-claude-bridge/blob/d4d0d217/src/message-digests.ts
 */
export function digest(turn: Exclude<Message, { role: "system" }>) {
  const hash = createHash("sha256");
  const string = (value: string) => hash.update(`s${value.length}:`).update(value, "utf16le");
  function argument(value: unknown): void {
    if (value === null) hash.update("null;");
    else if (typeof value === "string") string(value);
    else if (typeof value === "boolean") hash.update(value ? "b1" : "b0");
    else if (typeof value === "number" && Number.isFinite(value)) hash.update(`d${String(value).length}:${value}`);
    else if (Array.isArray(value)) {
      hash.update("a[");
      for (const item of value) argument(item);
      hash.update("]a");
    } else if (typeof value === "object" && [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
      hash.update("o{");
      for (const key of Object.keys(value).sort()) {
        string(key);
        argument(Reflect.get(value, key));
      }
      hash.update("}o");
    } else throw new Error("Unsupported Bridge tool input");
  }
  if (turn.role === "toolResult") {
    hash.update("toolResult:");
    string(turn.toolCallId);
    hash.update(turn.isError ? "b1" : "b0").update("tool-content:text:");
    string(turn.content.flatMap(block => block.type === "text" && block.text ? [block.text] : []).join("\n"));
  } else if (typeof turn.content === "string") {
    hash.update("user:string:");
    string(turn.content);
  } else {
    hash.update(`${turn.role}:blocks[`);
    for (const block of turn.content) {
      if (block.type === "text" && block.text) {
        hash.update("text:");
        string(block.text);
      } else if (block.type === "thinking" && block.thinkingSignature) {
        hash.update("thinking:");
        string(block.thinking);
        string(block.thinkingSignature);
      } else if (block.type === "toolCall") {
        hash.update("toolCall:");
        string(block.id);
        string(block.name);
        argument(block.arguments);
      }
    }
    hash.update(`]${turn.role}`);
  }
  return hash.digest("hex");
}
