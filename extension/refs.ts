import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

type Block = TextContent | ImageContent;

const NUMBER_BLOCK = /^\[#(\d+)\]$/;
const WIDE_RANGE = 5;

export const isNumberBlock = (part: { type: string; text?: string }): boolean =>
  part.type === "text" && NUMBER_BLOCK.test(part.text ?? "");

/**
 * The message with its recall number as a trailing text block of its own, so
 * the original text stays byte-identical. Only user and tool-result messages
 * are numbered: assistant content carries provider signatures. A block copied
 * in from an older message is replaced, so no two messages share a number.
 */
export function withNumber(message: AgentMessage, number: number): AgentMessage | undefined {
  if (message.role !== "user" && message.role !== "toolResult") return undefined;
  const blocks: Block[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : [...message.content];
  const last = blocks.at(-1);
  if (last && isNumberBlock(last)) blocks.pop();
  blocks.push({ type: "text", text: `[#${number}]` });
  return { ...message, content: blocks } as AgentMessage;
}

export interface CitationReport {
  text: string;
  /** Citations removed because no message has that number. */
  dropped: number;
  /** Ranges kept that span more than five messages. */
  wide: number;
}

const ITEM = String.raw`#?\d+(?:\s*[~–-]\s*#?\d+)?`;
const GROUP = new RegExp(String.raw`\s*\(\s*(?:refs?\s+)?${ITEM}(?:\s*,\s*${ITEM})*\s*\)`, "gi");

/**
 * Rewrites every parenthesized citation list to `(#1, #4~#6)` and removes the
 * numbers that are not messages of the session. Only lists made of nothing but
 * numbers are touched, and only when they are marked as citations by `#` or
 * `ref`; `(1~9)` and `PR #4512` in running text stay as written.
 */
export function checkCitations(index: string, isMessage: (number: number) => boolean): CitationReport {
  let dropped = 0;
  let wide = 0;
  const text = index.replace(GROUP, (group) => {
    if (!/#|ref/i.test(group)) return group;
    const kept: string[] = [];
    for (const item of group.match(new RegExp(ITEM, "g")) ?? []) {
      const [from, to = from] = (item.match(/\d+/g) ?? []).map(Number);
      const ends = [...new Set([from, to])].filter(isMessage);
      dropped += new Set([from, to]).size - ends.length;
      if (ends.length === 2 && from < to) {
        if (to - from + 1 > WIDE_RANGE) wide++;
        kept.push(`#${from}~#${to}`);
      } else {
        kept.push(...ends.map((n) => `#${n}`));
      }
    }
    return kept.length ? `${group.match(/^\s*/)![0]}(${kept.join(", ")})` : "";
  });
  return { text, dropped, wide };
}
