import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { readFileSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, Context, ModelsRequestTransforms } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkHistory, uuid } from "./history";
import { installation } from "./installation";
import { paths, reserve, snapshot } from "./records";

type Send = (request: Context, session?: string, options?: ModelsRequestTransforms) => Promise<AssistantMessage>;
export type BridgeWriter = (context: Context, signal: AbortSignal, send: Send) => Promise<AssistantMessage>;

function prepare(pi: ExtensionAPI, ctx: ExtensionContext, session: string, context: Context) {
  const installed = installation(pi, ctx, session);
  if (!installed) return;
  const { sessions, binary } = installed;
  const parent = sessions.states.get(session);
  const model = ctx.model;
  if (!parent || parent.dirtyTail !== false || parent.cwd !== ctx.cwd || !uuid(parent.ccSessionId) ||
      sessions.writers.has(parent.ccSessionId) || !model || ![model.id, `${model.id}[1m]`].includes(parent.model)) return;
  const p = paths(parent.cwd);
  const source = p.log(parent.ccSessionId);
  const stamp = snapshot(source);
  const plan = checkHistory(context, parent, readFileSync(source, "utf8"));
  const original = structuredClone(parent);
  const job = randomUUID();
  return {
    job, binary, request: plan.request,
    reserveAfterAuth() {
      const active = installation(pi, ctx, session);
      const current = paths(ctx.cwd);
      if (ctx.model !== model || ctx.sessionManager.getSessionId() !== session || active?.version !== installed?.version ||
          active?.binary !== binary || active.sessions !== sessions || sessions.states.get(session) !== parent ||
          !isDeepStrictEqual(parent, original) || current.project !== p.project || current.tickets !== p.tickets ||
          snapshot(source) !== stamp) return;
      return reserve(p, sessions, job, { ...original, dirtyTail: true }, plan);
    },
  };
}

/** A provider result (including an abort) need not mean the CLI has closed its files.
 * https://nodejs.org/api/diagnostics_channel.html#child_process
 * https://nodejs.org/api/child_process.html#event-close
 */
async function run(attempt: NonNullable<ReturnType<typeof prepare>>, signal: AbortSignal, send: Send, context: Context) {
  const { job, binary, request } = attempt;
  let records: ReturnType<typeof reserve>;
  let stoppedBeforeDispatch = false;
  const scope = new AsyncLocalStorage<string>();
  let count = 0;
  let target: string | undefined;
  let closed = false;
  let settled = false;
  const finish = () => {
    if (!settled || !closed || count !== 1 || !target) return;
    const id = target;
    setImmediate(() => {
      try { records?.finish(id); } catch {}
    });
  };
  const observe = (event: unknown) => {
    if (!records || scope.getStore() !== job || ++count > 1) return;
    const child = (event as { process: ChildProcess }).process;
    child.once("spawn", () => {
      try {
        if (realpathSync(child.spawnfile) !== binary) return;
        target = records?.target(child.spawnargs);
        child.once("close", () => {
          closed = true;
          finish();
        });
      } catch {}
    });
  };
  subscribe("child_process", observe);
  let result: AssistantMessage;
  try {
    result = await scope.run(job, () => send(request, job, {
      transformHeaders(headers) {
        signal.throwIfAborted();
        if (records) throw new Error("Repeated Bridge preparation");
        try { records = attempt.reserveAfterAuth(); } catch {}
        if (!records) {
          stoppedBeforeDispatch = true;
          throw new Error("Bridge recording changed during preparation");
        }
        return headers;
      },
    }));
  } finally {
    unsubscribe("child_process", observe);
    scope.disable();
    settled = true;
    finish();
  }
  if (stoppedBeforeDispatch && !records && result.stopReason === "error" && !signal.aborted) return send(context);
  return result;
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
    return attempt ? run(attempt, signal, send, context) : send(context);
  };
}
