import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_COMPACTION_SETTINGS } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { aheadStartTokens, AheadWriter, type AheadMiss } from "./ahead";
import { runRecallCommand } from "./vcc/commands/recall";
import { vccCompact, type OwnCutCancelReason } from "./vcc/compact";
import { parseKeepAndPrompt } from "./vcc/core/compact-args";
import { buildGlobalIndexById, INHERITED_REFS_TYPE, loadGlobalNumbering, nextMessageNumber, type InheritedRefs } from "./vcc/core/global-indices";
import { stripRecallNote } from "./vcc/core/summarize";
import { RECALL_TOOL_NAME, registerRecallTool } from "./vcc/tools/recall";
import { withNumber } from "./refs";
import {
  addState,
  latestState,
  resolveWriter,
  withState,
  type LiveRequest,
  type SeparateReason,
  type StateRecord,
  type StateWriter,
  type WriterProblem,
  type WriterResolution,
} from "./state";

const COMMAND = "vcc-hybrid";
const STATE_VIEW_TYPE = "vcc-hybrid-state-view";
const SUBCOMMANDS = [
  { value: "state", label: "state", description: "Show the current state index" },
  { value: "recall", label: "recall", description: "Search earlier parts of this session" },
];

/**
 * Context the live-conversation request needs left in the window: the index
 * (8K), the instruction, the model's reasoning and Pi's own safety margin.
 */
const LIVE_ROOM_TOKENS = 24_000;

/**
 * Pi's own transports. They use the session id only for cache routing, so a
 * second request can carry it while the agent works. A provider registered by
 * an extension may tie the id to the request in progress.
 */
const BUILT_IN_APIS: ReadonlySet<string> = new Set([
  "openai-completions",
  "mistral-conversations",
  "openai-responses",
  "azure-openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "bedrock-converse-stream",
  "google-generative-ai",
  "google-vertex",
  "pi-messages",
]);

const CANCEL_MESSAGES: Record<OwnCutCancelReason, string> = {
  no_live_messages: "vcc-hybrid: nothing to compact.",
  too_few_live_messages: "vcc-hybrid: too few messages to compact.",
};

const WRITER_PROBLEMS: Record<WriterProblem, (setting?: string) => string> = {
  "no-session-model": () => "no session model is selected",
  "invalid-settings": (setting) => `vccHybrid ${setting} is not an object`,
  "invalid-model": (setting) => `vccHybrid.model ${setting} is not a "provider/model" string`,
  "invalid-thinking": (setting) => `vccHybrid.thinking ${setting} is not one of off, minimal, low, medium, high, xhigh, max`,
  "unknown-model": (setting) => `vccHybrid.model ${setting} is not a known model`,
  "no-auth": (setting) => `vccHybrid.model ${setting} has no configured credentials`,
};

export default function vccHybrid(pi: ExtensionAPI): void {
  registerRecallTool(pi);
  pi.registerCommand(COMMAND, {
    description: "vcc-hybrid: state (show the state index) or recall <query> (search this session)",
    getArgumentCompletions: (prefix) => {
      const items = SUBCOMMANDS.filter((item) => item.value.startsWith(prefix.trim()));
      return items.length > 0 ? items : null;
    },
    handler: (args, ctx) => runCommand(pi, args, ctx),
  });
  pi.registerEntryRenderer(STATE_VIEW_TYPE, (entry, { expanded }, theme) => {
    const record = entry.data as StateRecord | undefined;
    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(theme.bold(`vcc-hybrid state index: ${describeState(record)}`)));
    if (record?.text) box.addChild(new Text(expanded ? record.text : theme.fg("dim", firstLines(record.text, 5))));
    return box;
  });
  const ahead = new AheadWriter();
  pi.on("session_start", (event, ctx) => {
    ahead.reset();
    if (event.reason === "fork" && event.previousSessionFile) keepForkedRefs(pi, ctx, event.previousSessionFile);
    checkSetup(pi, ctx);
  });
  pi.on("session_shutdown", () => ahead.reset());
  pi.on("message_end", (event, ctx) => {
    const message = withNumber(event.message, nextMessageNumber(ctx.sessionManager.getEntries()));
    return message ? { message } : undefined;
  });
  pi.on("context", (event, ctx) => ({ messages: withState(event.messages, ctx.sessionManager.getBranch()) }));
  // The agent's last request, to check that the writer's request repeats it.
  // It stops being the start of the next request when the context is rebuilt.
  let lastPayload: unknown;
  pi.on("before_provider_request", (event) => {
    lastPayload = event.payload;
  });
  pi.on("session_compact", () => {
    lastPayload = undefined;
    ahead.reset();
  });
  pi.on("model_select", () => {
    lastPayload = undefined;
  });
  pi.on("turn_end", (event, ctx) => {
    if (event.outcome === "completed") writeAhead(pi, ctx, ahead, lastPayload);
  });
  pi.on("session_before_compact", (event, ctx) => compact(pi, event, ctx, ahead, lastPayload));
}

/**
 * Starts writing the index in the background once the context is close to the
 * compaction threshold. The agent does not wait for it; the compaction does.
 */
function writeAhead(pi: ExtensionAPI, ctx: ExtensionContext, ahead: AheadWriter, lastPayload: unknown): void {
  if (!ahead.canStart || !ctx.model) return;
  const { compaction } = pi.getSettings();
  if (compaction?.enabled === false) return;
  const reserveTokens =
    compaction?.modelOverrides?.[`${ctx.model.provider}/${ctx.model.id}`]?.reserveTokens ??
    compaction?.reserveTokens ??
    DEFAULT_COMPACTION_SETTINGS.reserveTokens;
  const tokens = ctx.getContextUsage()?.tokens;
  if (tokens == null || tokens < aheadStartTokens(ctx.model.contextWindow, reserveTokens)) return;
  const writer = writerFor(pi, ctx);
  if (!writer.ok) return;
  const branchEntries = ctx.sessionManager.getBranch();
  const through = branchEntries.at(-1)?.id;
  if (!through) return;
  const request = liveRequest(pi, ctx, writer.source, lastPayload, { tokens, working: true });
  ahead.start(through, async (signal) => {
    const written = await addState(
      // Nothing is compacted yet: the index covers the whole conversation so far.
      { summary: "", firstKeptEntryId: "", tokensBefore: tokens, details: {} },
      { branchEntries, session: ctx.sessionManager, ahead: true, ...request },
      writer.writer,
      signal,
      writer.fallback,
    );
    return { record: written.details.hybridMemory, ...(written.usage ? { usage: written.usage } : {}) };
  });
}

function writerSettings(pi: ExtensionAPI): unknown {
  return (pi.getSettings() as { vccHybrid?: unknown }).vccHybrid;
}

function writerFor(pi: ExtensionAPI, ctx: ExtensionContext): WriterResolution {
  const { timeoutMs, maxRetries, maxRetryDelayMs } = pi.getSettings().retry?.provider ?? {};
  const retry: StateWriter["retry"] = {
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(maxRetries === undefined ? {} : { maxRetries }),
    ...(maxRetryDelayMs === undefined ? {} : { maxRetryDelayMs }),
  };
  return resolveWriter(writerSettings(pi), ctx, retry);
}

/** The live-conversation request for a context of `tokens`, or why the writer gets the separate request. */
function liveRequest(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  source: "session" | "setting",
  lastPayload: unknown,
  context: { tokens: number; working: boolean; overflow?: boolean },
): { live: LiveRequest } | { separate: SeparateReason } {
  const settings = pi.getSettings();
  if (source === "setting" || !ctx.model) return { separate: "configured-model" };
  if (context.overflow) return { separate: "overflow" };
  if (settings.images?.blockImages) return { separate: "images-blocked" };
  if (ctx.model.contextWindow - context.tokens < LIVE_ROOM_TOKENS) return { separate: "no-room" };
  const sessionId = !context.working || BUILT_IN_APIS.has(ctx.model.api) ? ctx.sessionManager.getSessionId() : undefined;
  return {
    live: {
      lastPayload,
      options: {
        ...(sessionId ? { sessionId } : {}),
        ...(settings.transport ? { transport: settings.transport } : {}),
        ...(settings.thinkingBudgets ? { thinkingBudgets: settings.thinkingBudgets } : {}),
      },
    },
  };
}

async function compact(
  pi: ExtensionAPI,
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  ahead: AheadWriter,
  lastPayload: unknown,
): Promise<SessionBeforeCompactResult | undefined> {
  const args = parseKeepAndPrompt(event.customInstructions);
  let written: Awaited<ReturnType<AheadWriter["take"]>>;
  try {
    written = await ahead.take(event.branchEntries, Boolean(args.followUpPrompt), event.signal);
  } catch (error) {
    if (event.signal.aborted) return { cancel: true };
    throw error;
  }
  const index = typeof written === "string" ? undefined : written;
  const uncoveredFrom = index && event.branchEntries[event.branchEntries.findIndex(({ id }) => id === index.through) + 1]?.id;
  let vcc: ReturnType<typeof vccCompact>;
  try {
    vcc = vccCompact(event, ctx.sessionManager, { ...args, ...(uncoveredFrom ? { keepFrom: uncoveredFrom } : {}) });
  } catch (error) {
    notify(ctx, `vcc-hybrid: summary failed (${errorText(error)}); using Pi's default compaction.`, "warning");
    return undefined;
  }
  if (!vcc.ok) {
    if (event.reason === "overflow" || event.willRetry) return undefined;
    notify(ctx, CANCEL_MESSAGES[vcc.reason], "warning");
    return { cancel: true };
  }
  if (!pi.getActiveTools().includes(RECALL_TOOL_NAME)) vcc.compaction.summary = stripRecallNote(vcc.compaction.summary);
  const turns = `kept ${vcc.stats.keptUserTurns}/${vcc.stats.totalUserTurns} turns, ~${formatTokens(vcc.stats.keptTokensEst)} tok`;
  if (index) {
    const asOf = index.record.coveredThrough ? buildGlobalIndexById(ctx.sessionManager.getEntries()).get(index.record.coveredThrough) : undefined;
    const record: StateRecord = {
      ...index.record,
      ...(index.record.status === "ready" && asOf !== undefined ? { asOf } : {}),
      ...(index.record.written ? { written: { ...index.record.written, ahead: true } } : {}),
    };
    notify(ctx, `vcc-hybrid: ${turns}; state index ${describeState(record)}.`, "info");
    return {
      compaction: { ...vcc.compaction, ...(index.usage ? { usage: index.usage } : {}), details: { ...vcc.compaction.details, hybridMemory: record } },
    };
  }
  const writer = writerFor(pi, ctx);
  if (!writer.ok) {
    notify(ctx, `vcc-hybrid: ${turns}; state index skipped: ${WRITER_PROBLEMS[writer.problem](writer.setting)}.`, "warning");
    return { compaction: vcc.compaction };
  }
  try {
    const compaction = await addState(
      vcc.compaction,
      {
        branchEntries: event.branchEntries,
        session: ctx.sessionManager,
        focus: args.followUpPrompt || undefined,
        ...liveRequest(pi, ctx, writer.source, lastPayload, {
          tokens: event.preparation.tokensBefore,
          working: !ctx.isIdle(),
          overflow: event.reason === "overflow",
        }),
        notAhead: written as AheadMiss,
      },
      writer.writer,
      event.signal,
      writer.fallback,
    );
    const record = compaction.details.hybridMemory;
    notify(ctx, `vcc-hybrid: ${turns}; state index ${describeState(record)}.`, record.status === "failed" ? "warning" : "info");
    return { compaction };
  } catch (error) {
    if (event.signal.aborted) return { cancel: true };
    throw error;
  }
}

async function runCommand(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext): Promise<void> {
  const trimmed = args.trim();
  const [sub = ""] = trimmed.split(/\s+/, 1);
  const rest = trimmed.slice(sub.length).trim();
  if (sub === "state") {
    pi.appendEntry(STATE_VIEW_TYPE, latestState(ctx.sessionManager.getBranch()) ?? null);
    return;
  }
  if (sub === "recall") {
    runRecallCommand(pi, rest, ctx);
    return;
  }
  ctx.ui.notify(`Usage: /${COMMAND} state | recall <query>`, "warning");
}

function keepForkedRefs(pi: ExtensionAPI, ctx: ExtensionContext, previousSessionFile: string): void {
  const previous = loadGlobalNumbering(previousSessionFile);
  if (!previous) return;
  const refs: InheritedRefs["refs"] = {};
  let renumbered = false;
  for (const [id, index] of buildGlobalIndexById(ctx.sessionManager.getEntries())) {
    const inherited = previous.byId.get(id);
    if (inherited === undefined) continue;
    refs[id] = inherited;
    renumbered ||= inherited !== index;
  }
  if (renumbered) pi.appendEntry(INHERITED_REFS_TYPE, { refs, next: previous.next } satisfies InheritedRefs);
}

function checkSetup(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (pi.getCommands().some((command) => command.source === "extension" && /^pi-vcc(:\d+)?$/.test(command.name))) {
    notify(ctx, "vcc-hybrid: pi-vcc is also installed. Both handle compaction; remove pi-vcc.", "warning");
  }
  if (writerSettings(pi) !== undefined) {
    const writer = writerFor(pi, ctx);
    if (!writer.ok && writer.problem !== "no-session-model") notify(ctx, `vcc-hybrid: ${WRITER_PROBLEMS[writer.problem](writer.setting)}; compaction will skip the state index.`, "warning");
  }
}

function describeState(record: StateRecord | undefined | null): string {
  if (!record) return "none yet";
  const size = record.text ? `${record.text.split("\n").length} lines, ~${formatTokens(Math.ceil(record.text.length / 4))} tok` : "empty";
  const status = record.status === "failed" ? `not updated (${record.reason}); kept ${size}` : `${record.status} (${size})`;
  const switched = record.fallback ? `; switched to session model ${record.fallback.model} (${record.fallback.reason})` : "";
  const dropped = record.written?.dropped ? `; ${record.written.dropped} citations to unknown messages removed` : "";
  return status + (record.written?.ahead ? ", written ahead" : "") + switched + dropped;
}

function firstLines(text: string, count: number): string {
  const lines = text.split("\n");
  return lines.length <= count ? text : `${lines.slice(0, count).join("\n")}\n… ${lines.length - count} more lines`;
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function notify(ctx: ExtensionContext, message: string, level: "info" | "warning"): void {
  if (ctx.hasUI) ctx.ui.notify(message, level);
}
