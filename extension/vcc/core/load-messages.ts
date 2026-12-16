import type { Message } from "@earendil-works/pi-ai";
import { renderMessage, type RenderedEntry } from "./render-entries";
import { forEachJsonlLine } from "./jsonl";
import { createMessageNumbering, isCountedMessageEntry, readInheritedRefs } from "./global-indices";

export interface LoadedMessages {
  rendered: RenderedEntry[];
  rawMessages: Message[];
}

const isExcludedFromContext = (message: any): boolean =>
  message.role === "bashExecution" && Boolean(message.excludeFromContext);

export const loadAllMessages = (
  sessionFile: string,
  full: boolean,
  allowedEntryIds?: Set<string>,
): LoadedMessages => {
  const rendered: RenderedEntry[] = [];
  const rawMessages: Message[] = [];
  const numbering = createMessageNumbering(readInheritedRefs(sessionFile));

  const processLine = (line: Buffer) => {
    if (line.length === 0) return;
    let entry: any;
    try { entry = JSON.parse(line.toString("utf8")); } catch { return; }
    // Counting rule shared with src/core/global-indices.ts — both index
    // spaces must agree by construction.
    if (!isCountedMessageEntry(entry)) return;
    const messageIndex = numbering.number(entry);

    // Pi >= 1.0 persists the prompt/tool loadout as `role: "system"` message
    // entries, and a `!!` shell command as a bashExecution message with
    // excludeFromContext set, which Pi never sends to the model. Both still
    // occupy a `#N` index (shared counting rule), but recall never renders or
    // searches them.
    const allowed = (!allowedEntryIds || allowedEntryIds.has(entry.id))
      && entry.message.role !== "system"
      && !isExcludedFromContext(entry.message);
    if (allowed) {
      rendered.push(renderMessage(entry.message, messageIndex, full));
      rawMessages.push(entry.message);
    }
  };

  // Streamed via forEachJsonlLine: large sessions can exceed V8's maximum
  // string length before parsing even starts. A missing file yields an empty
  // result — Pi does not create a new session's JSONL until its first
  // persisted entry.
  forEachJsonlLine(sessionFile, processLine);

  return { rendered, rawMessages };
};
