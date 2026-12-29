import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { readFileSync, realpathSync } from "node:fs";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { copyHistory, uuid } from "./history";
import { installation } from "./installation";
import { paths, reserve } from "./records";

type Send = (request: Context, session?: string) => Promise<AssistantMessage>;
export type BridgeWriter = (context: Context, signal: AbortSignal, send: Send) => Promise<AssistantMessage>;

function prepare(pi: ExtensionAPI, ctx: ExtensionContext, session: string, context: Context) {
  const installed = installation(pi, ctx, session);
  if (!installed) return;
  const { sessions, binary } = installed;
  const parent = sessions.states.get(session);
  if (!parent || parent.cwd !== ctx.cwd || !uuid(parent.ccSessionId) || sessions.writers.has(parent.ccSessionId) ||
      !ctx.model || ![ctx.model.id, `${ctx.model.id}[1m]`].includes(parent.model)) return;
  const p = paths(parent.cwd);
  const job = randomUUID();
  const raw = readFileSync(p.log(parent.ccSessionId), "utf8");
  const { mirror, content, request } = copyHistory(context, parent, raw, randomUUID(), randomUUID());
  const records = reserve(p, sessions, job, parent.ccSessionId, mirror, content);
  if (records) return { records, binary, request, job };
}

/** A provider result (including an abort) need not mean the CLI has closed its files.
 * https://nodejs.org/api/diagnostics_channel.html#child_process
 * https://nodejs.org/api/child_process.html#event-close
 */
async function run(attempt: NonNullable<ReturnType<typeof prepare>>, signal: AbortSignal, send: Send) {
  const { job, binary, request, records } = attempt;
  const scope = new AsyncLocalStorage<string>();
  let count = 0;
  let target: string | undefined;
  let closed = false;
  let settled = false;
  let failed = false;
  const finish = () => {
    if (!settled || !closed || count !== 1 || !target) return;
    const id = target;
    setImmediate(() => {
      try { records.finish(id, failed || signal.aborted); } catch {}
    });
  };
  const observe = (event: unknown) => {
    if (scope.getStore() !== job || ++count > 1) return;
    const child = (event as { process: ChildProcess }).process;
    child.once("spawn", () => {
      try {
        if (realpathSync(child.spawnfile) !== binary) return;
        target = records.target(child.spawnargs);
        child.once("close", () => {
          closed = true;
          finish();
        });
      } catch {}
    });
  };
  subscribe("child_process", observe);
  try {
    const result = await scope.run(job, () => send(request, job));
    failed = result.stopReason === "error" || result.stopReason === "aborted";
    return result;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    unsubscribe("child_process", observe);
    scope.disable();
    settled = true;
    finish();
  }
}

export function bridgeWriter(pi: ExtensionAPI, ctx: ExtensionContext): BridgeWriter | undefined {
  if (ctx.model?.provider !== "claude-bridge") return;
  const session = ctx.sessionManager.getSessionId();
  const model = ctx.model;
  return (context, signal, send) => {
    let attempt;
    try {
      if (model === ctx.model && session === ctx.sessionManager.getSessionId()) attempt = prepare(pi, ctx, session, context);
    } catch {}
    return attempt ? run(attempt, signal, send) : send(context);
  };
}
