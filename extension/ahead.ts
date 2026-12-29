import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { addUsage, untilAborted, type IndexWrite, type StateRecord } from "./state";
import { isViewOnly } from "./notices";

/** The writer starts this many tokens before the compaction threshold, or at this share of a small window. */
const AHEAD_MARGIN_TOKENS = 30_000;
const AHEAD_MARGIN_SHARE = 0.15;
const MAX_FAILURES = 2;

/** Context size at which the index is written ahead of compaction. */
export function aheadStartTokens(contextWindow: number, reserveTokens: number): number {
  return contextWindow - reserveTokens - Math.min(AHEAD_MARGIN_TOKENS, contextWindow * AHEAD_MARGIN_SHARE);
}

/**
 * Why a compaction could not use an index written ahead of it. `not-kept` is
 * decided by the compaction: it could not keep every message the index had
 * not read.
 */
export type AheadMiss = "not-started" | "failed" | "focus" | "stale" | "not-kept";

export interface AheadIndex {
  record: StateRecord;
  /** The last session entry the index has read. */
  through: string;
}

/** Usage on a focus miss includes writes completed by the time it is read, scoped to the same reset interval. */
export type AheadResult = ({ index: AheadIndex } | { miss: AheadMiss }) & { usage?: Usage };

/**
 * One index write that runs while the agent keeps working. A compaction takes
 * its result, waiting for it if it is still running. After a failure the next
 * call to `start` tries once more; after a second failure, and after a
 * success, nothing more is written until `reset`.
 */
export class AheadWriter {
  private current: { through: string; job: Promise<StateRecord | undefined>; cancel: AbortController } | undefined;
  private failures = 0;
  private spent: { usage?: Usage } = {};

  get canStart(): boolean {
    return !this.current && this.failures < MAX_FAILURES;
  }

  /** Runs `write` on the conversation as it stands, which ends at entry `through`. */
  start(through: string, write: (signal: AbortSignal) => Promise<IndexWrite>): void {
    const cancel = new AbortController();
    const { spent } = this;
    const job = write(cancel.signal).then(
      ({ record, usage }) => {
        spent.usage = addUsage(spent.usage, usage);
        return record.status === "failed" ? undefined : record;
      },
      () => undefined,
    );
    const current = { through, job, cancel };
    this.current = current;
    void job.then((record) => {
      if (record || this.current !== current) return;
      this.current = undefined;
      this.failures++;
    });
  }

  /**
   * The index written ahead for this branch, or why there is none. Rejects
   * with the signal's reason when `signal` aborts during the wait; the write
   * itself keeps running.
   */
  async take(branchEntries: readonly SessionEntry[], hasFocus: boolean, signal: AbortSignal): Promise<AheadResult> {
    const { current, spent } = this;
    const miss = (reason: AheadMiss): AheadResult => ({ miss: reason, ...(spent.usage ? { usage: spent.usage } : {}) });
    if (!current) return miss(this.failures ? "failed" : "not-started");
    if (hasFocus) return {
      miss: "focus",
      get usage() { return spent.usage; },
    };
    const at = branchEntries.findIndex(({ id }) => id === current.through);
    if (at < 0) return miss("stale");
    const later = branchEntries.slice(at + 1);
    if (later.some((entry) => entry.type === "compaction")) return miss("stale");
    const record = await untilAborted(current.job, signal);
    if (!record) return miss("failed");
    const edited = new Set(later.filter((entry) => entry.type === "context_edit").map((entry) => entry.targetId));
    if (edited.size && branchEntries.some((entry, i) => {
      if (i > at || !edited.has(entry.id)) return false;
      if (entry.type === "custom_message") return !isViewOnly(entry.details);
      return entry.type === "message" && entry.message.role === "custom" && !isViewOnly(entry.message.details);
    })) return miss("stale");
    return { index: { record, through: current.through }, ...(spent.usage ? { usage: spent.usage } : {}) };
  }

  /** Stops a running write and forgets the result, when the context it was written for is gone. */
  reset(): void {
    this.current?.cancel.abort();
    this.current = undefined;
    this.failures = 0;
    this.spent = {};
  }
}
