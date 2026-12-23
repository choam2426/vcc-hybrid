import type { SessionBeforeCompactEvent, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { FileOps } from "../types";
import { resultsByCall } from "./tool-results";

type AgentMessage = SessionMessageEntry["message"];
type PiFileOps = SessionBeforeCompactEvent["preparation"]["fileOps"];

interface FileCall {
  name: string;
  path: string;
  failed: boolean;
}

const fileCallsOf = (messages: AgentMessage[]): FileCall[] => {
  const out: FileCall[] = [];
  const add = (name: string, args: Record<string, unknown> | undefined, failed: boolean) => {
    if (typeof args?.path === "string") out.push({ name, path: args.path, failed });
  };
  const results = resultsByCall(messages);
  for (const msg of messages) {
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "toolCall") add(part.name, part.arguments, results.get(part)?.isError === true);
      }
    } else if (msg.role === "toolResult") {
      for (const call of msg.nestedCalls?.calls ?? []) add(call.name, call.arguments, call.status === "error");
    }
  }
  return out;
};

/**
 * Pi's file lists without the paths that only failed calls name: Pi collects
 * the path of every read, write and edit call, whatever its result. `messages`
 * is the whole branch, so a path that a call before the last compaction did
 * change stays, as does a path no call in the branch names.
 */
export const succeededFileOps = (fileOps: PiFileOps, messages: AgentMessage[]): FileOps => {
  const calls = fileCallsOf(messages);
  const withoutFailed = (paths: Set<string>, tool: string): string[] => {
    const named = calls.filter((c) => c.name === tool);
    const failed = new Set(named.filter((c) => c.failed).map((c) => c.path));
    const succeeded = new Set(named.filter((c) => !c.failed).map((c) => c.path));
    return [...paths].filter((p) => !failed.has(p) || succeeded.has(p));
  };
  return {
    readFiles: withoutFailed(fileOps.read, "read"),
    modifiedFiles: [...withoutFailed(fileOps.written, "write"), ...withoutFailed(fileOps.edited, "edit")],
  };
};
