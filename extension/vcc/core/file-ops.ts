import type { SessionBeforeCompactEvent, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { FileOps } from "../types";
import { outcomesByCall } from "./tool-results";

type AgentMessage = SessionMessageEntry["message"];
type PiFileOps = SessionBeforeCompactEvent["preparation"]["fileOps"];

interface FileCall {
  kind: "read" | "modified";
  path: string;
  status: "ok" | "error" | "unknown";
}

// Pi carries the files an earlier compaction listed as modified over as
// edited, also those that were written, so writes and edits count as one kind.
const KINDS: Record<string, FileCall["kind"] | undefined> = { read: "read", write: "modified", edit: "modified" };

const fileCall = (name: string, args: Record<string, unknown> | undefined, status: FileCall["status"]): FileCall[] => {
  const kind = Object.hasOwn(KINDS, name) ? KINDS[name] : undefined;
  return kind && typeof args?.path === "string" ? [{ kind, path: args.path, status }] : [];
};

const directCalls = (messages: AgentMessage[]): FileCall[] => {
  const outcomes = outcomesByCall(messages);
  return messages.flatMap((msg) =>
    msg.role === "assistant" && Array.isArray(msg.content)
      ? msg.content.flatMap((part) => {
          if (part.type !== "toolCall") return [];
          const outcome = outcomes.get(part);
          return fileCall(part.name, part.arguments, outcome ? (outcome.isError ? "error" : "ok") : "unknown");
        })
      : []);
};

/** Calls made from a script, which Pi records on the script's result. */
const nestedCalls = (messages: AgentMessage[]): FileCall[] =>
  messages.flatMap((msg) =>
    msg.role === "toolResult"
      ? (msg.nestedCalls?.calls ?? []).flatMap((c) => fileCall(c.name, c.arguments, c.status === "unfinished" ? "unknown" : c.status))
      : []);

/**
 * Pi's file lists, corrected for a summary of `summarized`. Pi collects the
 * path of every read, write and edit call, whatever its result, up to its own
 * cut. A path stays unless calls for it failed and none in the whole `branch`
 * succeeded, so one that a call before the last compaction changed is kept.
 * Files that scripts in `summarized` read or changed are added, as Pi's cut
 * can come before them.
 */
export const succeededFileOps = (fileOps: PiFileOps, branch: AgentMessage[], summarized: AgentMessage[]): FileOps => {
  const calls = [...directCalls(branch), ...nestedCalls(branch)];
  const fromScripts = nestedCalls(summarized).filter((c) => c.status === "ok");
  const correct = (paths: string[], kind: FileCall["kind"]): string[] => {
    const named = (status: FileCall["status"]) => new Set(calls.filter((c) => c.kind === kind && c.status === status).map((c) => c.path));
    const failed = named("error");
    const succeeded = named("ok");
    return [
      ...paths.filter((p) => !failed.has(p) || succeeded.has(p)),
      ...fromScripts.filter((c) => c.kind === kind).map((c) => c.path),
    ];
  };
  return {
    readFiles: correct([...fileOps.read], "read"),
    modifiedFiles: correct([...fileOps.written, ...fileOps.edited], "modified"),
  };
};
