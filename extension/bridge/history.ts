import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getCurrentSystemMessage, getCurrentTools, getSystemMessageText, type Context, type Message } from "@earendil-works/pi-ai";
import { digest } from "./digest";

export interface Mirror {
  ccSessionId: string;
  cwd: string;
  model: string;
  promptDigest: string;
  digests: string[];
  uuids: string[];
  cuttable: boolean[];
  dirtyTail: boolean;
}

export function uuid(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(value);
}

function need(condition: unknown): asserts condition {
  if (!condition) throw new Error("Unsupported Claude Bridge history");
}

function text(content: unknown): string {
  if (typeof content === "string") return content;
  need(Array.isArray(content));
  return content.map((block) => {
    need(block.type === "text" && typeof block.text === "string" && (block.text || content.length === 1));
    return block.text;
  }).join("\n");
}

type Turn = Exclude<Message, { role: "system" }>;
const mcp = (name: string) => `mcp__custom-tools__${name}`;

function checkCalls(turns: Turn[]) {
  const ids = new Set<string>();
  const pending: { id: string; name: string }[] = [];
  for (const turn of turns) {
    if (turn.role === "toolResult") {
      const call = pending.shift();
      need(call && call.id === turn.toolCallId && call.name === turn.toolName);
      const result = text(turn.content);
      need(!result || result.trim());
      continue;
    }
    need(!pending.length);
    if (turn.role === "user") {
      need(text(turn.content));
      continue;
    }
    need(turn.role === "assistant" && turn.provider === "claude-bridge");
    for (const block of turn.content) {
      if (block.type !== "toolCall") continue;
      need(/^[a-zA-Z0-9_-]+$/.test(block.id) && !ids.has(block.id) && block.name && !block.name.startsWith("mcp__"));
      ids.add(block.id);
      pending.push(block);
    }
  }
  need(!pending.length);
}

function matchMessage(turn: Turn, payload: { role: string; content: unknown }) {
  const content = payload.content;
  need(payload.role === (turn.role === "assistant" ? "assistant" : "user"));
  if (turn.role === "user") return need(text(content) === text(turn.content));
  need(Array.isArray(content));
  if (turn.role === "toolResult") {
    const [result] = content;
    need(content.length === 1 && result.type === "tool_result" && result.tool_use_id === turn.toolCallId);
    need((result.is_error ?? false) === turn.isError && text(result.content) === text(turn.content));
    return;
  }
  need(content.length > 0 && turn.content.length === content.length);
  for (const [index, block] of turn.content.entries()) {
    const actual = content[index];
    if (block.type === "text") need(actual.type === "text" && actual.text === block.text);
    else if (block.type === "toolCall") {
      need(actual.type === "tool_use" && actual.id === block.id && actual.name === mcp(block.name));
      need(isDeepStrictEqual(actual.input, block.arguments));
    } else need(block.type === "thinking" && actual.type === "thinking" && actual.thinking === block.thinking &&
      block.thinkingSignature && actual.signature === block.thinkingSignature);
  }
}

/** Accept a linear, fully attributable recording. The writer may have one newer tool turn.
 * https://github.com/elidickinson/pi-claude-bridge/blob/d4d0d217/src/session-transcript.ts#L82-L155
 */
export function checkHistory(context: Context, parent: Mirror, raw: string) {
  const { messages } = context;
  const head = getCurrentSystemMessage(messages);
  const system = head ? getSystemMessageText(head) : context.systemPrompt ?? "";
  const tools = head ? getCurrentTools(messages) : context.tools ?? [];
  need(["claude_code", null].some(preset => parent.promptDigest ===
    createHash("sha256").update(JSON.stringify([preset, system])).digest("hex")));
  const turns = messages.filter(m => m.role !== "system");
  const instruction = turns.pop();
  need(instruction?.role === "user" && typeof instruction.content === "string");
  const n = parent.uuids.length;
  need(n >= 2 && n <= turns.length && parent.uuids.every(uuid) && new Set(parent.uuids).size === n);
  need(parent.cuttable.length === n && parent.cuttable.at(-1) === true && parent.cuttable.every(b => typeof b === "boolean"));
  const boundary = turns[n - 1];
  need(turns[0].role === "user" && boundary.role === "assistant" && boundary.content.some(block =>
    block.type === "text" && !["", "(no content)", "[Empty text removed]"].includes(block.text.trim())));
  checkCalls(turns);
  need(parent.digests.length === n && parent.digests.every((d, i) => digest(turns[i]) === d));
  const current = turns[n];
  let request = context;
  if (current) {
    const reply = turns[n + 1];
    need(current.role === "user" && reply?.role === "assistant" && reply.stopReason === "toolUse");
    need(turns[n + 2] && turns.slice(n + 2).every(turn => turn.role === "toolResult"));
    need(reply.content.every(block => block.type === "text" || block.type === "toolCall" ||
      (block.type === "thinking" && block.thinkingSignature)));
    const joined = [{ type: "text" as const, text: text(current.content) }];
    request = { ...context, messages: messages.map(m => m === current ? { ...current, content: joined } : m) };
  }
  const seen = new Set<string>();
  const singleToolTurn = turns.length === n + 3;
  const owners: unknown[] = [];
  const firstReply = turns.findIndex(turn => turn.role === "assistant");
  const lastReply = parent.uuids[n - 1];
  let forkAt = lastReply;
  let previousSystem: unknown;
  let org = false;
  const organizations = new Set<string>();
  function scope(record: Record<string, unknown>) {
    need(!("restricted" in record) && !("message" in record) &&
      !Object.keys(record).some(key => key.startsWith("rendered")));
    for (const key of ["organizationUuid", "orgUuid"]) {
      if (!(key in record)) continue;
      const value = record[key];
      need(uuid(value));
      organizations.add(value);
      need(organizations.size === 1);
    }
  }
  let previous: string | null = null;
  let index = 0;
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const row = JSON.parse(line);
    need(row.attachment?.type !== "queued_command");
    if (row.type === "session-owner") {
      need(!("uuid" in row) && !("parentUuid" in row) && !row.isSidechain);
      need(row.sessionId === parent.ccSessionId && uuid(row.accountUuid));
      scope(row);
      if (index < n) need(!owners.length || (owners.length === 1 && index <= firstReply));
      else need(index === n && singleToolTurn && forkAt !== lastReply && owners.length === 2);
      if (owners.length) need(isDeepStrictEqual(row, owners[0]));
      owners.push(row);
      continue;
    }
    if (!row.uuid && (["queue-operation", "atis-latch", "cost-state", "last-prompt", "tools-used"].includes(row.type) ||
        (row.type === "mode" && row.mode === "normal"))) continue;
    need(uuid(row.uuid) && !seen.has(row.uuid) && row.parentUuid === previous && !row.isSidechain);
    seen.add(row.uuid);
    need(row.sessionId === parent.ccSessionId && row.cwd === parent.cwd);
    previous = row.uuid;
    if (row.type === "attachment") {
      const a = row.attachment;
      need(index > 0 && index <= n);
      if (index === n) {
        need(row.parentUuid === lastReply && !row.isMeta && a.type === "prompt_snapshot");
        scope(row);
        scope(a);
        need(Array.isArray(previousSystem) && previousSystem.length && previousSystem.every(part => typeof part === "string"));
        need(isDeepStrictEqual(a.systemPrompt, previousSystem) && Array.isArray(a.tools));
        forkAt = row.uuid;
      }
      if (a.type === "credential_org") {
        need(!org);
        scope(row);
        scope(a);
        org = true;
      } else need(["environment", "model", "session_context", "date", "prompt_snapshot"].includes(a.type));
      if (a.type === "prompt_snapshot") {
        need(!system || a.systemPrompt.at(-1) === system);
        previousSystem = a.systemPrompt;
        if (a.tools) {
          need(a.tools.length === tools.length);
          for (const [i, tool] of tools.entries()) {
            const saved = a.tools[i];
            const name = mcp(tool.name);
            const description = tool.description;
            const input = JSON.parse(JSON.stringify(tool.parameters));
            need(saved.name === name && saved.description === description);
            if (index === n) need(isDeepStrictEqual(saved.schema, { name, description, input_schema: input }));
            else need(saved.schema.name === name && saved.schema.description === description &&
              isDeepStrictEqual(saved.schema.input_schema, input));
          }
        }
      }
    } else {
      need(index < n || (current && index < n + 2));
      if (index < n) need(row.uuid === parent.uuids[index]);
      need(row.type === row.message.role && !row.isMeta);
      matchMessage(turns[index++], row.message);
    }
  }
  need(index === n + (current ? 2 : 0));
  return { request, slot: turns.length, instruction: instruction.content, prefixWrite: !!current, forkAt, seen };
}
