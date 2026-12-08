import type { CompactionResult, ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import * as piCore from "@earendil-works/pi-coding-agent";
import { compileRanked } from "./core/summarize";
import { normalize } from "./core/normalize";
import { getSessionGlobalIndexById } from "./core/global-indices";
import { isSkippedCustom, toLiveMessage, toLlmSafe, toSummaryMessage } from "./core/summary-messages";
import type { ParsedCompactionArgs } from "./core/compact-args";
import { calibrateCharsPerToken, estimateMessageContentChars, estimateMessageContentTokens, estimateTokensFromChars } from "./core/token-estimate";
import type { VccHybridCompactionDetails } from "./details";

export type BudgetCutKind = "no_anchor" | "oversized_tail" | "uncovered";
export const OVERSIZED_TAIL_FACTOR = 2.5;

const normalizeKeepUserTurns = (keepUserTurns: number): number => {
  if (!Number.isFinite(keepUserTurns)) return 0;
  return Math.max(0, Math.floor(keepUserTurns));
};

interface EntryWithMessage {
  entry: { id: string; type: string };
  message: { role: string; content: unknown };
}

/** True when the prefix would contribute at least one block to the summary.
 * Runs the same path as the summarizer (skipCustomTypes filter, convertToLlm,
 * normalize): custom_message and branch_summary become user content and render,
 * while role "system" passes through unchanged and renders nothing. */
const prefixHasRenderableContent = (prefix: EntryWithMessage[], skipCustomTypes: readonly string[]): boolean =>
  normalize(
    prefix.filter((m) => !isSkippedCustom(m.message, skipCustomTypes)).flatMap((m) => toLlmSafe(m.message)),
  ).length > 0;

export type OwnCutCancelReason =
  | "no_live_messages"
  | "too_few_live_messages";

export type OwnCutResult =
  | {
      ok: true;
      messages: any[];
      /** Entry ids parallel to `messages` — used to resolve global `#N` refs. */
      selectedIds: string[];
      firstKeptEntryId: string;
      compactAll: boolean;
      keptUserTurns: number;
      totalUserTurns: number;
      requestedKeepUserTurns: number;
      keepFallbackToCompactAll: boolean;
      budgetCut?: BudgetCutKind;
    }
  | { ok: false; reason: OwnCutCancelReason };

export const collectLiveMessages = (branchEntries: any[]): EntryWithMessage[] => {
  if (branchEntries.some((entry) => entry.type === "context_edit")) {
    // Pi owns edit ordering and compaction visibility. Keep source ids for recall
    // refs, but use projected messages for summaries, calibration and tail cuts.
    // Namespace access preserves loading on older supported hosts without this
    // export. If edited history reaches such a host, defer via the hook error
    // rather than silently resurrecting omitted/replaced content.
    const project = (piCore as any).buildSessionProjection;
    if (typeof project !== "function") throw new Error("Context-edited history requires Pi's buildSessionProjection");
    return project(branchEntries).entries.flatMap(({ sourceEntry: entry, messages }: any) =>
      entry.type === "compaction" ? [] : messages.map((message: any) => ({ entry, message })),
    );
  }

  // Find the last compaction entry and its firstKeptEntryId
  let lastCompactionIdx = -1;
  let lastKeptId: string | undefined;
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    if (branchEntries[i].type === "compaction") {
      lastCompactionIdx = i;
      lastKeptId = branchEntries[i].firstKeptEntryId;
      break;
    }
  }

  // Orphan recovery: triggers when lastKeptId is set to "" (sentinel from prior
  // compact-all) OR set to an id that no longer exists in the branch. In both cases,
  // start collecting from right after the last compaction entry.
  const hasPriorCompaction = lastCompactionIdx >= 0;
  const hasValidKeptId = !!lastKeptId && branchEntries.some((e: any) => e.id === lastKeptId);
  const orphanRecovery = hasPriorCompaction && !hasValidKeptId;

  // Collect live messages
  const liveMessages: EntryWithMessage[] = [];
  if (orphanRecovery) {
    for (let i = lastCompactionIdx + 1; i < branchEntries.length; i++) {
      const e = branchEntries[i];
      if (e.type === "compaction") continue;
      const m = toLiveMessage(e);
      if (m) liveMessages.push({ entry: e, message: m });
    }
  } else {
    let foundKept = !lastKeptId; // if no prior compaction, start collecting immediately
    for (const e of branchEntries) {
      if (!foundKept && e.id === lastKeptId) foundKept = true;
      if (!foundKept) continue;
      if (e.type === "compaction") continue;
      const m = toLiveMessage(e);
      if (m) liveMessages.push({ entry: e, message: m });
    }
  }
  return liveMessages;
};

export function buildOwnCut(
  branchEntries: any[],
  keepUserTurns = 1,
  skipCustomTypes: readonly string[] = [],
): OwnCutResult {
  const normalizedKeepUserTurns = normalizeKeepUserTurns(keepUserTurns);
  const liveMessages = collectLiveMessages(branchEntries);

  if (liveMessages.length === 0) return { ok: false, reason: "no_live_messages" };
  if (liveMessages.length <= 2) return { ok: false, reason: "too_few_live_messages" };
  // A window with nothing renderable compiles to "" whichever cut is chosen, so
  // the hook would store an empty summary while keeping everything. Treat it as
  // nothing to compact — include it in compactAll, declare it empty.
  if (!prefixHasRenderableContent(liveMessages, skipCustomTypes)) return { ok: false, reason: "no_live_messages" };

  const userIndices = liveMessages.reduce<number[]>((acc, e, i) => {
    if (e.message.role === "user") acc.push(i);
    return acc;
  }, []);
  const compactAll = (keepFallbackToCompactAll: boolean) => ({
    ok: true as const,
    messages: liveMessages.map((e) => e.message),
    selectedIds: liveMessages.map((e) => e.entry.id),
    firstKeptEntryId: "",
    compactAll: true,
    keptUserTurns: 0,
    totalUserTurns: userIndices.length,
    requestedKeepUserTurns: normalizedKeepUserTurns,
    keepFallbackToCompactAll,
  });

  if (normalizedKeepUserTurns <= 0) return compactAll(false);

  // Summarize all messages before the requested kept user-turn tail.
  const targetUserIdx = userIndices.length - normalizedKeepUserTurns;
  const cutIdx = targetUserIdx >= 0 ? userIndices[targetUserIdx] : -1;

  if (cutIdx <= 0) {
    // Keep request cannot form a safe boundary (single user prompt, no user prompt,
    // or keep larger than available user turns), so compact EVERYTHING and keep no tail.
    // firstKeptEntryId="" is a sentinel: pi-core's buildSessionContext won't match it
    // (so 0 kept from pre-compaction), and next buildOwnCut triggers orphan recovery.
    return compactAll(true);
  }

  // A prefix that renders no block would compile to "", storing an empty summary
  // while keeping every message: context never shrinks and the next agent_end
  // re-triggers compaction indefinitely. Pi 1.0 persists the prompt/tool loadout
  // as a role:"system" entry (agent-session _preparePromptAndToolLoadout) that
  // renders nothing, so when it alone precedes the first user message the prefix
  // is empty; a custom_message listed in skipCustomTypes does the same. Fall back
  // to compact-all, the same path already used when no safe boundary exists;
  // applyTailBudget then decides the tail.
  if (!prefixHasRenderableContent(liveMessages.slice(0, cutIdx), skipCustomTypes)) return compactAll(true);

  return {
    ok: true,
    messages: liveMessages.slice(0, cutIdx).map((e) => e.message),
    selectedIds: liveMessages.slice(0, cutIdx).map((e) => e.entry.id),
    firstKeptEntryId: liveMessages[cutIdx].entry.id,
    compactAll: false,
    keptUserTurns: userIndices.length - targetUserIdx,
    totalUserTurns: userIndices.length,
    requestedKeepUserTurns: normalizedKeepUserTurns,
    keepFallbackToCompactAll: false,
  };
}

// Token-budget tail cut: rescue default-path sessions when the user-turn
// anchored tail is absent (autonomous: no user boundary in the live window)
// or oversized (a single giant last user turn). Cuts at the nearest valid
// non-toolResult boundary, mirroring pi-core's findCutPoint.
export const findBudgetCutIndex = (
  live: EntryWithMessage[],
  maxTokens: number,
  charsPerToken?: number,
): number => {
  let acc = 0;
  let crossed = -1;
  for (let i = live.length - 1; i >= 0; i--) {
    acc += estimateMessageContentTokens(live[i].message.content, charsPerToken);
    if (acc >= maxTokens) {
      crossed = i;
      break;
    }
  }
  if (crossed < 0) return -1;
  // Snap forward off any toolResult to the next valid boundary.
  for (let j = Math.max(crossed, 1); j < live.length; j++) {
    if (live[j].message.role !== "toolResult") return j;
  }
  return -1;
};

export const applyTailBudget = (
  branchEntries: any[],
  cut: OwnCutResult,
  opts: { maxTokens?: number; oversizedFactor?: number; charsPerToken?: number; skipCustomTypes?: readonly string[] } = {},
): OwnCutResult => {
  if (!cut.ok) return cut;
  const maxTokens = opts.maxTokens ?? MAX_SMART_TAIL_TOKENS;
  const factor = opts.oversizedFactor ?? OVERSIZED_TAIL_FACTOR;
  const live = collectLiveMessages(branchEntries);
  // Same guard as buildOwnCut, for the compact-all re-cut: a budget cut right
  // after a lone system entry (first user message alone over budget) would
  // summarize nothing. Case B never needs it: its cut extends a prefix that
  // already renders.
  const renders = (idx: number) => prefixHasRenderableContent(live.slice(0, idx), opts.skipCustomTypes ?? []);

  const budgetResult = (idx: number, budgetCut: BudgetCutKind): OwnCutResult => ({
    ok: true,
    messages: live.slice(0, idx).map((m) => m.message),
    selectedIds: live.slice(0, idx).map((m) => m.entry.id),
    firstKeptEntryId: live[idx].entry.id,
    compactAll: false,
    keptUserTurns: live.slice(idx).filter((m) => m.message.role === "user").length,
    totalUserTurns: live.filter((m) => m.message.role === "user").length,
    requestedKeepUserTurns: cut.requestedKeepUserTurns,
    keepFallbackToCompactAll: false,
    budgetCut,
  });

  // Case A: no user anchor → compact-all. Re-cut to a token budget unless the
  // compact-all came from explicit keep:0 (which must be respected absolutely).
  if (cut.compactAll) {
    if (!cut.keepFallbackToCompactAll) return cut;
    const idx = findBudgetCutIndex(live, maxTokens, opts.charsPerToken);
    if (idx < 0 || !renders(idx)) return cut;
    return budgetResult(idx, "no_anchor");
  }

  // Case B: oversized user-boundary tail. Only re-cut when the kept tail exceeds
  // maxTokens * factor (tolerance zone below is unchanged).
  const tailStart = cut.messages.length; // equals the cut index in the live window
  let tailTokens = 0;
  for (let i = tailStart; i < live.length; i++) {
    tailTokens += estimateMessageContentTokens(live[i].message.content, opts.charsPerToken);
  }
  if (tailTokens <= maxTokens * factor) return cut;
  const idx = findBudgetCutIndex(live, maxTokens, opts.charsPerToken);
  if (idx <= tailStart) return cut;
  return budgetResult(idx, "oversized_tail");
};

/**
 * Moves the cut back to `keepFrom`, the first entry that an index written
 * ahead of this compaction has not read, so that everything the index does
 * not cover stays in the context. The cut is left alone when it is already
 * there or earlier, and when the tail from `keepFrom` exceeds the retention
 * ceiling; the next index then covers what was cut.
 */
export const keepUncovered = (
  branchEntries: any[],
  cut: OwnCutResult,
  keepFrom: string,
  opts: { maxTokens: number; charsPerToken?: number },
): OwnCutResult => {
  if (!cut.ok) return cut;
  const from = branchEntries.findIndex((e: any) => e.id === keepFrom);
  if (from < 0) return cut;
  const uncovered = new Set(branchEntries.slice(from).map((e: any) => e.id));
  const live = collectLiveMessages(branchEntries);
  const idx = live.findIndex((m) => uncovered.has(m.entry.id));
  const ownIdx = cut.compactAll ? live.length : cut.messages.length;
  if (idx <= 0 || idx >= ownIdx || live[idx].message.role === "toolResult") return cut;
  let tailTokens = 0;
  for (let i = idx; i < live.length; i++) {
    tailTokens += estimateMessageContentTokens(live[i].message.content, opts.charsPerToken);
  }
  if (tailTokens > opts.maxTokens * OVERSIZED_TAIL_FACTOR) return cut;
  if (!prefixHasRenderableContent(live.slice(0, idx), [])) return cut;
  return {
    ok: true,
    messages: live.slice(0, idx).map((m) => m.message),
    selectedIds: live.slice(0, idx).map((m) => m.entry.id),
    firstKeptEntryId: live[idx].entry.id,
    compactAll: false,
    keptUserTurns: live.slice(idx).filter((m) => m.message.role === "user").length,
    totalUserTurns: live.filter((m) => m.message.role === "user").length,
    requestedKeepUserTurns: cut.requestedKeepUserTurns,
    keepFallbackToCompactAll: false,
    budgetCut: "uncovered",
  };
};

// ── smart keep-tail: boost default keep when tail is small ──

export const MIN_SMART_TAIL_TOKENS = 5_000;
export const MAX_SMART_TAIL_TOKENS = 25_000;

/**
 * The kept tail's thresholds scale with Pi's `keepRecentTokens`, which Pi's own
 * /compact check and per-model overrides already use. At Pi's default they are
 * the values the benchmark measured.
 */
export const tailThresholds = (keepRecentTokens: number): { minTokens: number; maxTokens: number } => {
  const scale = keepRecentTokens / piCore.DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
  return { minTokens: MIN_SMART_TAIL_TOKENS * scale, maxTokens: MAX_SMART_TAIL_TOKENS * scale };
};

export interface ResolveSmartKeepOptions {
  branchEntries: any[];
  /** Requested keep:N; null when user did not specify (default path). */
  requestedKeepUserTurns: number | null;
  /** True when user typed keep:N explicitly — always respected. */
  explicit: boolean;
  /** Setting toggle. */
  smartKeepTail: boolean;
  /** Injectable thresholds for tests. */
  minTokens?: number;
  maxTokens?: number;
  /** Calibrated chars/token for the current session; defaults to heuristic when omitted. */
  charsPerToken?: number;
}

export interface ResolveSmartKeepResult {
  keepUserTurns: number;
  smartAdjusted: boolean;
  /** Original base keep, for toast like "1→3". */
  fromKeep: number;
}

/**
 * Estimate tail tokens for a given keep:N.
 * Returns null when keep would trigger compact-all (tail lost) or cancel,
 * so the resolver can stop growing instead of selecting a value that
 * discards the tail entirely.
 */
const tailTokensForKeep = (branchEntries: any[], keepUserTurns: number, charsPerToken?: number): number | null => {
  const cut = buildOwnCut(branchEntries, keepUserTurns);
  if (!cut.ok || cut.compactAll) return null;
  const idx = branchEntries.findIndex((e: any) => e.id === cut.firstKeptEntryId);
  if (idx < 0) return null;
  const kept = branchEntries.slice(idx).filter((e: any) => e.type === "message");
  const chars = kept.reduce(
    (sum: number, e: any) => sum + estimateMessageContentChars(e.message?.content),
    0,
  );
  return estimateTokensFromChars(chars, charsPerToken);
};

/**
 * Resolve the effective keep:N.
 * - Explicit keep:N from the user is always respected.
 * - smartKeepTail=false → old behavior (default keep:1).
 * - smartKeepTail=true → if keep:1 tail <= minTokens, grow keep to the
 *   largest N whose tail stays <= maxTokens. Stops at compact-all boundary.
 */
export const resolveSmartKeepUserTurns = (opts: ResolveSmartKeepOptions): ResolveSmartKeepResult => {
  const minTokens = opts.minTokens ?? MIN_SMART_TAIL_TOKENS;
  const maxTokens = opts.maxTokens ?? MAX_SMART_TAIL_TOKENS;
  const baseKeep = opts.requestedKeepUserTurns ?? 1;

  if (opts.explicit || !opts.smartKeepTail) {
    return { keepUserTurns: baseKeep, smartAdjusted: false, fromKeep: baseKeep };
  }

  const baseTokens = tailTokensForKeep(opts.branchEntries, baseKeep, opts.charsPerToken);
  // base tail already above min (or unmeasurable / compact-all) → don't grow.
  if (baseTokens == null || baseTokens > minTokens) {
    return { keepUserTurns: baseKeep, smartAdjusted: false, fromKeep: baseKeep };
  }

  const baseCut = buildOwnCut(opts.branchEntries, baseKeep);
  const totalUserTurns = baseCut.ok ? baseCut.totalUserTurns : 0;

  let selected = baseKeep;
  for (let k = baseKeep + 1; k <= totalUserTurns; k++) {
    const tokens = tailTokensForKeep(opts.branchEntries, k, opts.charsPerToken);
    if (tokens == null || tokens > maxTokens) break;
    selected = k;
  }

  return {
    keepUserTurns: selected,
    smartAdjusted: selected !== baseKeep,
    fromKeep: baseKeep,
  };
};


const RANKED_BRIEF_BUDGET_TOKENS = 1100;
const RANKED_BRIEF_CEILING_TOKENS = 2000;
const RANKED_BRIEF_TOKENS_PER_BLOCK = 15;

export interface VccCompactionStats {
  summarized: number;
  keptUserTurns: number;
  totalUserTurns: number;
  keptTokensEst: number;
}

export type VccCompaction =
  | { ok: true; compaction: CompactionResult<VccHybridCompactionDetails> & { details: VccHybridCompactionDetails }; stats: VccCompactionStats }
  | { ok: false; reason: OwnCutCancelReason };

export function vccCompact(
  event: Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries" | "reason" | "willRetry">,
  sessionManager: ExtensionContext["sessionManager"],
  keep: Pick<ParsedCompactionArgs, "keepUserTurns" | "keepUserTurnsExplicit"> & { keepFrom?: string },
): VccCompaction {
  const { preparation, reason, willRetry } = event;
  const branchEntries = event.branchEntries as any[];
  const keepUserTurns = keep.keepUserTurns ?? 1;

  const calibrationCut = buildOwnCut(branchEntries, 0);
  const calibrationMessageChars = calibrationCut.ok
    ? calibrationCut.messages.reduce(
        (sum: number, message: any) => sum + estimateMessageContentChars(message.content),
        0,
      )
    : 0;
  const calibrationSummaryChars = typeof preparation.previousSummary === "string"
    ? preparation.previousSummary.length
    : 0;
  const tokenEstimate = calibrateCharsPerToken(
    calibrationMessageChars + calibrationSummaryChars,
    preparation.tokensBefore,
  );

  const tail = tailThresholds(preparation.settings.keepRecentTokens);
  const smartKeep = resolveSmartKeepUserTurns({
    ...tail,
    branchEntries,
    requestedKeepUserTurns: keep.keepUserTurnsExplicit ? keepUserTurns : null,
    explicit: keep.keepUserTurnsExplicit,
    smartKeepTail: true,
    charsPerToken: tokenEstimate.charsPerToken,
  });
  let ownCut = buildOwnCut(branchEntries, smartKeep.keepUserTurns);
  if (ownCut.ok && !keep.keepUserTurnsExplicit) {
    ownCut = applyTailBudget(branchEntries, ownCut, { maxTokens: tail.maxTokens, charsPerToken: tokenEstimate.charsPerToken });
    if (keep.keepFrom) ownCut = keepUncovered(branchEntries, ownCut, keep.keepFrom, { maxTokens: tail.maxTokens, charsPerToken: tokenEstimate.charsPerToken });
  }
  if (!ownCut.ok) return { ok: false, reason: ownCut.reason };

  const agentMessages = ownCut.messages;
  const firstKeptEntryId = ownCut.firstKeptEntryId;

  // Recall indexes the entire session, so a message without a known global
  // index must not fall back to its position in this summary's window.
  const globalIndexById = getSessionGlobalIndexById(sessionManager);
  const convertedWithIndices: Array<{ message: any; sourceIndex: number | undefined }> = [];
  for (let i = 0; i < agentMessages.length; i++) {
    const message = toSummaryMessage(agentMessages[i]);
    if (message) convertedWithIndices.push({ message, sourceIndex: globalIndexById?.get(ownCut.selectedIds[i]) });
  }

  const keptIdx = branchEntries.findIndex((e: any) => e.id === firstKeptEntryId);
  const keptEntries = keptIdx >= 0 ? branchEntries.slice(keptIdx).filter((e: any) => e.type === "message") : [];
  const keptChars = keptEntries.reduce(
    (sum: number, e: any) => sum + estimateMessageContentChars(e.message?.content),
    0,
  );

  const summary = compileRanked({
    messages: convertedWithIndices.map((x) => x.message),
    sourceIndices: convertedWithIndices.map((x) => x.sourceIndex),
    previousSummary: preparation.previousSummary,
    fileOps: {
      readFiles: [...preparation.fileOps.read],
      modifiedFiles: [...preparation.fileOps.written, ...preparation.fileOps.edited],
    },
    ranking: {
      maxBriefChars: Math.round(RANKED_BRIEF_BUDGET_TOKENS * tokenEstimate.charsPerToken),
      maxBriefCharsCeiling: Math.round(RANKED_BRIEF_CEILING_TOKENS * tokenEstimate.charsPerToken),
      briefCharsPerBlock: Math.round(RANKED_BRIEF_TOKENS_PER_BLOCK * tokenEstimate.charsPerToken),
    },
  });

  return {
    ok: true,
    compaction: {
      summary,
      details: {
        compactor: "vcc-hybrid",
        // version 2 = refs are session-global (recall index space).
        version: 2,
        sections: [...summary.matchAll(/^\[(.+?)\]/gm)].map((m) => m[1]),
        sourceMessageCount: agentMessages.length,
        previousSummaryUsed: Boolean(preparation.previousSummary),
        reason,
        willRetry,
      },
      tokensBefore: preparation.tokensBefore,
      firstKeptEntryId,
    },
    stats: {
      summarized: agentMessages.length,
      keptUserTurns: ownCut.keptUserTurns,
      totalUserTurns: ownCut.totalUserTurns,
      keptTokensEst: estimateTokensFromChars(keptChars, tokenEstimate.charsPerToken),
    },
  };
}
