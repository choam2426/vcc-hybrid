/**
 * Session-global message indices — the single definition of the `#N` index space.
 *
 * Recall (`src/core/load-messages.ts`) numbers every `type == "message"` entry
 * in session-file order, counting across compaction windows and abandoned
 * branches. Compaction summaries must emit the same numbers, but `normalize`
 * historically numbered the selected window from zero. This module owns the
 * counting rule so both sides agree by construction.
 *
 * Ported from k0valik/pi-blackhole commit f82e07a (issue #28); the file
 * fallback streams via forEachJsonlLine instead of readFileSync so giant
 * sessions stay within PR #26's memory bounds.
 */
import { forEachJsonlLine } from "./jsonl";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Entries counted by the global `#N` index: persisted message entries. */
export const isCountedMessageEntry = (entry: any): boolean =>
  entry?.type === "message" && entry.message != null;

/**
 * Custom entry vcc-hybrid appends to a forked session. Pi's fork copies only
 * the active path into a new file, so without it messages copied from a
 * branched session would be renumbered and the copied summaries' `#N` would
 * point at other messages. `refs` keeps each copied message's number from the
 * previous file; messages without one are numbered from `next`.
 */
export const INHERITED_REFS_TYPE = "vcc-hybrid-refs";

export interface InheritedRefs {
  refs: Record<string, number>;
  next: number;
}

const inheritedRefsOf = (entry: any): InheritedRefs | undefined =>
  entry?.type === "custom" && entry.customType === INHERITED_REFS_TYPE ? entry.data : undefined;

export const findInheritedRefs = (entries: readonly any[]): InheritedRefs | undefined => {
  for (let i = entries.length - 1; i >= 0; i--) {
    const refs = inheritedRefsOf(entries[i]);
    if (refs) return refs;
  }
  return undefined;
};

const INHERITED_REFS_MARKER = Buffer.from(`"${INHERITED_REFS_TYPE}"`);

export const readInheritedRefs = (sessionFile: string): InheritedRefs | undefined => {
  let found: InheritedRefs | undefined;
  forEachJsonlLine(sessionFile, (line) => {
    if (!line.includes(INHERITED_REFS_MARKER)) return;
    try {
      found = inheritedRefsOf(JSON.parse(line.toString("utf8"))) ?? found;
    } catch {
      // Corrupt lines are silently dropped by pi too.
    }
  });
  return found;
};

/** Numbers counted message entries in session-file order; call it once per counted entry. */
export const createMessageNumbering = (inherited: InheritedRefs | undefined) => {
  let next = inherited?.next ?? 0;
  return {
    number(entry: any): number {
      const id = entry?.id;
      if (inherited && typeof id === "string" && Object.hasOwn(inherited.refs, id)) return inherited.refs[id];
      return next++;
    },
    next: () => next,
  };
};

/**
 * Accumulates the id → global-index mapping one entry at a time so both the
 * in-memory array path and the streaming file path share one counting rule.
 *
 * Entries without a usable id are still counted (they occupy an index) but
 * produce no map entry. Duplicate ids are ambiguous — dropped fail-closed so
 * callers emit no ref instead of a wrong one.
 */
const createGlobalIndexBuilder = (inherited: InheritedRefs | undefined) => {
  const byId = new Map<string, number>();
  const ambiguous = new Set<string>();
  const numbering = createMessageNumbering(inherited);
  return {
    add(entry: any) {
      if (!isCountedMessageEntry(entry)) return;
      const id = entry?.id;
      const messageIndex = numbering.number(entry);
      if (typeof id === "string" && id.length > 0) {
        if (byId.has(id) || ambiguous.has(id)) {
          byId.delete(id);
          ambiguous.add(id);
        } else {
          byId.set(id, messageIndex);
        }
      }
    },
    map: () => byId,
    next: numbering.next,
  };
};

/**
 * Map session entry ids to their global message index (position among counted
 * message entries in array order, which matches session-file order).
 */
export const buildGlobalIndexById = (entries: readonly any[]): Map<string, number> => {
  const b = createGlobalIndexBuilder(findInheritedRefs(entries));
  for (const entry of entries) b.add(entry);
  return b.map();
};

/** The number the next message appended to these entries will get. */
export const nextMessageNumber = (entries: readonly any[]): number => {
  const b = createGlobalIndexBuilder(findInheritedRefs(entries));
  for (const entry of entries) b.add(entry);
  return b.next();
};

/**
 * Build the same map by streaming a session JSONL file. Malformed lines are
 * skipped silently (load-messages already skips them). Returns undefined when
 * the file cannot be read (missing or IO error).
 */
export const loadGlobalIndexById = (sessionFile: string): Map<string, number> | undefined =>
  loadGlobalNumbering(sessionFile)?.byId;

/** The id → index map of a session file, and the index its next message would get. */
export const loadGlobalNumbering = (sessionFile: string): { byId: Map<string, number>; next: number } | undefined => {
  let ok: boolean;
  let b: ReturnType<typeof createGlobalIndexBuilder>;
  try {
    b = createGlobalIndexBuilder(readInheritedRefs(sessionFile));
    ok = forEachJsonlLine(sessionFile, (line) => {
      if (line.length === 0) return;
      try {
        b.add(JSON.parse(line.toString("utf8")));
      } catch {
        // Corrupt lines are silently dropped by pi too.
      }
    });
  } catch {
    return undefined;
  }
  return ok ? { byId: b.map(), next: b.next() } : undefined;
};

/** Prefer the in-memory tree, which is in the same order as the session file. */
export const getSessionGlobalIndexById = (
  sessionManager: ExtensionContext["sessionManager"] | undefined,
): Map<string, number> | undefined => {
  try {
    const entries = sessionManager?.getEntries?.();
    if (Array.isArray(entries)) return buildGlobalIndexById(entries);
  } catch {}
  try {
    const file = sessionManager?.getSessionFile?.();
    if (typeof file === "string" && file) return loadGlobalIndexById(file);
  } catch {}
};
