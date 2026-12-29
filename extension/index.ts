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
import { recheck } from "./bridge/records";
import { bridgeWriter } from "./bridge/writer";
import { runRecallCommand } from "./vcc/commands/recall";
import { vccCompact, type OwnCutCancelReason } from "./vcc/compact";
import { parseKeepAndPrompt } from "./vcc/core/compact-args";
import { buildGlobalIndexById, INHERITED_REFS_TYPE, loadGlobalNumbering, type InheritedRefs } from "./vcc/core/global-indices";
import { stripRecallNote } from "./vcc/core/summarize";
import { RECALL_TOOL_NAME, registerRecallTool } from "./vcc/tools/recall";
import { AgentRequest, toolHistory } from "./writer-tools";
import { messageNumbers, withNumbers } from "./numbers";
import { isViewOnly } from "./notices";
import {
  addState,
  addUsage,
  latestState,
  sessionWriter,
  summaryWithoutState,
  withStateSummary,
  writeIndex,
  type LiveRequest,
  type SeparateReason,
  type StateRecord,
  type StateWriter,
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
  let agent = new AgentRequest();
  const startOver = () => {
    agent = new AgentRequest();
    ahead.reset();
  };
  pi.on("session_start", (event, ctx) => {
    startOver();
    if (event.reason === "fork" && event.previousSessionFile) keepForkedRefs(pi, ctx, event.previousSessionFile);
    recheck(ctx.cwd);
    checkSetup(pi, ctx);
  });
  pi.on("session_shutdown", startOver);
  pi.on("before_agent_start", (event) => agent.start(event.systemPromptOptions));
  // A `context` handler that changes the list makes Pi fold mid-conversation
  // system messages into the first one; `context_with_system` output is sent as returned.
  pi.on("context_with_system", (event, ctx) => {
    agent.observe(event.messages, pi.getActiveTools());
    return { messages: withNumbers(event.messages, messageNumbers(ctx.sessionManager)).messages };
  });
  pi.on("before_provider_request", (event) => {
    agent.payload = event.payload;
  });
  pi.on("session_compact", () => {
    agent.compacted();
    ahead.reset();
  });
  pi.on("session_tree", startOver);
  pi.on("model_select", () => {
    agent.modelChanged();
    ahead.reset();
  });
  pi.on("turn_end", (event, ctx) => {
    // Pi drops a reply cut off at the output limit and compacts before it retries.
    const cutOff = (event.message as { stopReason?: string }).stopReason === "length";
    if (event.outcome === "completed" && !cutOff) writeAhead(pi, ctx, ahead, agent);
  });
  pi.on("session_before_compact", (event, ctx) => compact(pi, event, ctx, ahead, agent));
}

/**
 * Starts writing the index in the background once the context is close to the
 * compaction threshold. The agent does not wait for it; the compaction does.
 * Without the live-conversation request nothing is written ahead, and the
 * compaction writes the index itself.
 */
function writeAhead(pi: ExtensionAPI, ctx: ExtensionContext, ahead: AheadWriter, agent: AgentRequest): void {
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
  if (!writer) return;
  const branchEntries = ctx.sessionManager.getBranch();
  const through = branchEntries.at(-1)?.id;
  if (!through) return;
  const request = liveRequest(pi, ctx, writer.model, agent, { tokens, working: true });
  if (!("live" in request) || !request.live.tools) return;
  if (toolHistory(ctx.sessionManager.buildSessionProjection().messages) !== request.live.tools.history) return;
  request.live.bridge = bridgeWriter(pi, ctx);
  ahead.start(through, (signal) => writeIndex({ branchEntries, session: ctx.sessionManager, live: request.live }, writer, signal));
}

function writerFor(pi: ExtensionAPI, ctx: ExtensionContext): StateWriter | undefined {
  const { timeoutMs, maxRetries, maxRetryDelayMs } = pi.getSettings().retry?.provider ?? {};
  const retry: StateWriter["retry"] = {
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(maxRetries === undefined ? {} : { maxRetries }),
    ...(maxRetryDelayMs === undefined ? {} : { maxRetryDelayMs }),
  };
  return sessionWriter(ctx, retry);
}

/** The live-conversation request for a context of `tokens`, or why the writer gets the separate request. */
function liveRequest(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  model: StateWriter["model"],
  agent: AgentRequest,
  context: { tokens: number; working: boolean; overflow?: boolean },
): { live: LiveRequest } | { separate: SeparateReason } {
  const settings = pi.getSettings();
  if (context.overflow) return { separate: "overflow" };
  if (settings.images?.blockImages) return { separate: "images-blocked" };
  if (model.contextWindow - context.tokens < LIVE_ROOM_TOKENS) return { separate: "no-room" };
  const sessionId = !context.working || BUILT_IN_APIS.has(model.api) ? ctx.sessionManager.getSessionId() : undefined;
  return {
    live: {
      lastPayload: agent.payload,
      tools: agent.tools(pi.getActiveTools()),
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
  agent: AgentRequest,
): Promise<SessionBeforeCompactResult | undefined> {
  const args = parseKeepAndPrompt(event.customInstructions);
  const { branchEntries } = event;
  let taken: Awaited<ReturnType<AheadWriter["take"]>>;
  try {
    taken = await ahead.take(branchEntries, Boolean(args.followUpPrompt), event.signal);
  } catch (error) {
    if (event.signal.aborted) return { cancel: true };
    throw error;
  }
  let index = "index" in taken ? taken.index : undefined;
  let miss: AheadMiss | undefined = "miss" in taken ? taken.miss : undefined;
  const read = index ? branchEntries.findIndex(({ id }) => id === index!.through) : -1;
  // After an overflow the cut follows the usual rule: keeping every unread message could overflow again.
  const keepFrom = index && event.reason !== "overflow" ? branchEntries[read + 1]?.id : undefined;
  let vcc: ReturnType<typeof vccCompact>;
  try {
    // Pi counted the previous summary with its index; the next summary replaces that index.
    const { previousSummary } = event.preparation;
    const merged = previousSummary && summaryWithoutState(previousSummary, branchEntries);
    vcc = vccCompact(event, ctx.sessionManager, { ...args, ...(keepFrom ? { keepFrom } : {}) }, merged);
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
    // The index stands in for the removed messages only if it has read them all.
    const kept = branchEntries.findIndex(({ id }) => id === vcc.compaction.firstKeptEntryId);
    const unread = branchEntries.slice(read + 1, kept < 0 ? branchEntries.length : kept);
    const notices = new Set(unread.filter((entry) => entry.type === "custom_message").map(({ id }) => id));
    const missedNotice = notices.size > 0 && ctx.sessionManager.buildSessionProjection().entries.some(({ sourceEntry, messages }) =>
      notices.has(sourceEntry.id) && messages.some((message) => message.role === "custom" && !isViewOnly(message.details)),
    );
    if (missedNotice || unread.some((entry) => entry.type === "message")) {
      index = undefined;
      miss = "not-kept";
    }
  }
  if (index) {
    notify(ctx, `vcc-hybrid: ${turns}; state index ${describeState(index.record)}.`, "info");
    const compaction = { ...vcc.compaction, ...(taken.usage ? { usage: taken.usage } : {}), details: { ...vcc.compaction.details, hybridMemory: index.record } };
    return { compaction: withStateSummary(compaction, index.record) };
  }
  const writer = writerFor(pi, ctx);
  if (!writer) {
    notify(ctx, `vcc-hybrid: ${turns}; state index skipped: no session model is selected.`, "warning");
    return { compaction: withStateSummary(vcc.compaction, latestState(branchEntries)) };
  }
  try {
    const compaction = await addState(
      vcc.compaction,
      {
        branchEntries,
        session: ctx.sessionManager,
        focus: args.followUpPrompt || undefined,
        ...liveRequest(pi, ctx, writer.model, agent, {
          tokens: event.preparation.tokensBefore,
          working: !ctx.isIdle(),
          overflow: event.reason === "overflow",
        }),
        ...(miss ? { notAhead: miss } : {}),
      },
      writer,
      event.signal,
    );
    const record = compaction.details.hybridMemory;
    notify(ctx, `vcc-hybrid: ${turns}; state index ${describeState(record)}.`, record.status === "failed" ? "warning" : "info");
    // Writes ahead that this compaction did not use were still paid for.
    const usage = addUsage(taken.usage, compaction.usage);
    return { compaction: withStateSummary({ ...compaction, ...(usage ? { usage } : {}) }, record) };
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
  if ((pi.getSettings() as { vccHybrid?: unknown }).vccHybrid !== undefined) {
    notify(ctx, "vcc-hybrid: the vccHybrid settings are no longer used; the session model writes the state index. Remove them from settings.json.", "warning");
  }
}

function describeState(record: StateRecord | undefined | null): string {
  if (!record) return "none yet";
  const lines = record.text ? record.text.split("\n").length : 0;
  const size = lines ? `${lines} line${lines === 1 ? "" : "s"}` : "empty";
  const status = record.status === "failed" ? `not updated (${record.reason}); kept ${size}` : `${record.status} (${size})`;
  const dropped = record.written?.dropped ? `; ${record.written.dropped} citations to unknown messages removed` : "";
  return status + (record.written?.ahead ? ", written ahead" : "") + dropped;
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
