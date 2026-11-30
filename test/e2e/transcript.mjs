import { readFileSync } from "node:fs";

const clip = (text, max) => (text.length <= max ? text : `${text.slice(0, max)}\n… (${text.length - max} more chars)`);

function text(content) {
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => {
    if (part.type === "text") return part.text;
    if (part.type === "toolCall") return `→ ${part.name}(${JSON.stringify(part.arguments)})`;
    if (part.type === "thinking") return "";
    return `[${part.type}]`;
  }).filter(Boolean).join("\n");
}

export function renderTranscript(file) {
  const lines = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const [header, ...entries] = lines;
  const out = [`# ${file}`, header.parentSession ? `Forked from ${header.parentSession}` : ""];
  for (const entry of entries) {
    if (entry.type === "message") {
      const { role } = entry.message;
      const body = text(entry.message.content);
      if (role === "user") {
        const filler = body.startsWith("Background material batch");
        out.push(`## user (${entry.id})`, filler ? clip(body, 120) : clip(body, 3000));
      } else if (role === "assistant") {
        out.push(`## assistant (${entry.id})`, clip(body, 4000));
      } else if (role === "toolResult") {
        out.push(`### ${entry.message.toolName} result`, "```", clip(body, 800), "```");
      }
    } else if (entry.type === "compaction") {
      const memory = entry.details?.hybridMemory;
      out.push(
        `## COMPACTION (${entry.id}) tokensBefore=${entry.tokensBefore} firstKept=${entry.firstKeptEntryId}`,
        `<details><summary>summary (${entry.summary.length} chars)</summary>\n\n\`\`\`\n${entry.summary}\n\`\`\`\n</details>`,
        `**State index**: ${memory ? `${memory.status}${memory.reason ? ` (${memory.reason})` : ""}, coveredThrough=${memory.coveredThrough}` : "none"}`,
        memory?.text ? `\`\`\`\n${memory.text}\n\`\`\`` : "",
      );
    }
  }
  return out.filter((line) => line !== "").join("\n\n");
}
