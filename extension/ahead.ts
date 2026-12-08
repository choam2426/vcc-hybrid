import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { untilAborted, type StateRecord } from "./state";

/** The writer starts this many tokens before the compaction threshold, or at this share of a small window. */
const AHEAD_MARGIN_TOKENS = 30_000;
const AHEAD_MARGIN_SHARE = 0.15;
const MAX_FAILURES = 2;

/** Context size at which the index is written ahead of compaction. */
export function aheadStartTokens(contextWindow: number, reserveTokens: number): number {
  return contextWindow - reserveTokens - Math.min(AHEAD_MARGIN_TOKENS, contextWindow * AHEAD_MARGIN_SHARE);
}

/** Why a compaction could not use an index written ahead of it. */
export type AheadMiss = "not-started" | "failed" | "focus" | "stale";

export interface AheadWrite {
  record: StateRecord;
  usage?: Usage;
}

export interface AheadIndex extends AheadWrite {
  /** The last session entry the index has read. */
  through: string;
}

/**
 * One index write that runs while the agent keeps working. A compaction takes
 * its result, waiting for it if it is still running. After a failure the next
 * call to `start` tries once more; after a second failure, and after a
 * success, nothing more is written until `reset`.
 */
export class AheadWriter {
  private current: { through: string; job: Promise<AheadWrite | undefined>; cancel: AbortController } | undefined;
  private failures = 0;

  get canStart(): boolean {
    return !this.current && this.failures < MAX_FAILURES;
  }

  /** Runs `write` on the conversation as it stands, which ends at entry `through`. */
  start(through: string, write: (signal: AbortSignal) => Promise<AheadWrite>): void {
    const cancel = new AbortController();
    const job = write(cancel.signal).then(
      (written) => (written.record.status === "failed" ? undefined : written),
      () => undefined,
    );
    const current = { through, job, cancel };
    this.current = current;
    void job.then((written) => {
      if (written || this.current !== current) return;
      this.current = undefined;
      this.failures++;
    });
  }

  /**
   * The index written ahead for this branch, or why there is none. Rejects
   * with the signal's reason when `signal` aborts during the wait; the write
   * itself keeps running.
   */
  async take(branchEntries: readonly SessionEntry[], hasFocus: boolean, signal: AbortSignal): Promise<AheadIndex | AheadMiss> {
    const { current } = this;
    if (!current) return this.failures ? "failed" : "not-started";
    if (hasFocus) return "focus";
    const at = branchEntries.findIndex(({ id }) => id === current.through);
    if (at < 0 || branchEntries.slice(at + 1).some((entry) => entry.type === "compaction")) return "stale";
    const written = await untilAborted(current.job, signal);
    return written ? { ...written, through: current.through } : "failed";
  }

  /** Stops a running write and forgets the result, when the context it was written for is gone. */
  reset(): void {
    this.current?.cancel.abort();
    this.current = undefined;
    this.failures = 0;
  }
}
