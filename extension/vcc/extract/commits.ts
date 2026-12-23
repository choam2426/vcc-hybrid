import type { NormalizedBlock } from "../types";
import { inHeredocData } from "../core/brief";
import { withNestedCalls } from "../core/nested-calls";

interface CommitInfo {
  hash?: string;
  message: string;
}

const COMMIT_MSG_RE = /git\s+commit[^\n]*?\s-[A-Za-z]*m\s+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\$?'((?:[^'\\]|\\.)*)')/g;
// `-F -` / `--file=-` reads the message from stdin; the heredoc feeding it sits on the same command.
// A file path after -F cannot be read from the transcript, so it is not matched.
const STDIN_HEREDOC_COMMIT_RE =
  /git\s+commit[^\n]*?(?:\s-[A-Za-z]*F|\s--file)(?:\s+|=)-(?=\s)[^\n]*?<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))[^\n]*(?:\r?\n|\\n)/;
const cleanMessage = (msg: string): string =>
  msg.replace(/\\"/g, '"').replace(/\\'/g, "'").trim();

const linesOf = (text: string): string[] => text.split(/\\n|\n/);

interface Subject {
  /** Its first line, as the summary shows it. */
  message: string;
  /** All of it on one line, as git prints a subject wrapped over several. */
  full: string;
}

/** Subject from the lines of a commit message: those before the first blank one. */
const subjectFromLines = (lines: string[]): Subject => {
  const trimmed = lines.map((l) => l.trim());
  const end = trimmed.indexOf("");
  const subject = end < 0 ? trimmed : trimmed.slice(0, end);
  return { message: subject[0] ?? "", full: subject.join(" ") };
};

// COMMIT_MSG_RE only yields the `$(cat <<...` opener (truncated at the inner quote for <<"DELIM"), so heredoc -m is re-read from the raw command.
const HEREDOC_COMMIT_CMD_RE =
  /^git\s+commit[^\n"'&;|]*?\s-[A-Za-z]*m\s+"\$\(cat\s+<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))(?:\r?\n|\\n)/;

const heredocSubject = (rest: string, delim: string): Subject => {
  const lines = linesOf(rest).map((l) => l.trim());
  const end = lines.indexOf(delim);
  const body = end < 0 ? lines : lines.slice(0, end);
  const start = body.findIndex((l) => l !== "");
  return subjectFromLines(start < 0 ? [] : body.slice(start).map(cleanMessage));
};

const subjectFromHeredocCmd = (cmd: string): Subject | null => {
  const m = cmd.match(HEREDOC_COMMIT_CMD_RE);
  if (!m) return null;
  const delim = m[1] ?? m[2] ?? m[3] ?? "";
  return heredocSubject(cmd.slice(m.index! + m[0].length), delim);
};

const subjectFromStdinHeredoc = (cmd: string): Subject | null => {
  const m = cmd.match(STDIN_HEREDOC_COMMIT_RE);
  if (!m) return null;
  const delim = m[1] ?? m[2] ?? m[3] ?? "";
  return heredocSubject(cmd.slice(m.index! + m[0].length), delim);
};

// A later `git commit` starts a new commit only at a command boundary, so prose in a message that says "git commit" does not split it.
const COMMIT_START_RE = /\bgit\s+commit\b/g;
const commitSegments = (cmd: string): string[] => {
  const starts: number[] = [];
  // A `git commit` written in a heredoc body is text, not a command that ran.
  const isData = inHeredocData(cmd);
  for (const m of cmd.matchAll(COMMIT_START_RE)) {
    if (isData(m.index!)) continue;
    if (starts.length === 0 || /(?:^|[;&|(\n])\s*$/.test(cmd.slice(0, m.index))) starts.push(m.index!);
  }
  return starts.map((at, k) => cmd.slice(at, starts[k + 1]));
};

/** Subject of the one `git commit ...` in `seg`, or null when it cannot be read. */
const subjectOf = (seg: string): Subject | null => {
  // A `-m` in the body of this commit's own heredoc is message text, not its flag.
  const isData = inHeredocData(seg);
  const m = [...seg.matchAll(COMMIT_MSG_RE)].find((x) => !isData(x.index!));
  if (!m) return subjectFromStdinHeredoc(seg);
  // First -m is `"$(cat <<DELIM ...`: COMMIT_MSG_RE only sees `$(cat <<...`, so read the heredoc body.
  const heredoc = m[1] !== undefined && /^\$\(cat\s+<</.test(m[1])
    ? subjectFromHeredocCmd(seg.slice(m.index!))
    : null;
  const subject = heredoc ?? subjectFromLines(linesOf(cleanMessage(m[1] ?? m[2] ?? m[3] ?? "")));
  return heredoc === null && /^\$\(cat\s+<</.test(subject.message) ? null : subject;
};

// `[branch <hash>] <subject>` (git commit), `<hash> [(refs)] <subject>` (git log --oneline) or `ok ✓ <hash> <subject>` (rtk).
const HASH_SUBJECT_LINE_RE = /(?:\[\S+\s+([0-9a-f]{7,12})\]|^\s*(?:ok\s+(?:✓\s+)?)?([0-9a-f]{7,12})(?:\s+\([^)]*\))?)\s+(.*)/;

/**
 * Hash from an output line that names the commit's subject. With `cutShort`
 * the line may hold only the start of the subject (`| cut -c`, a width limit).
 */
const hashForSubject = (output: string, message: string, cutShort = false): string | undefined => {
  for (const line of output.split("\n")) {
    const m = line.match(HASH_SUBJECT_LINE_RE);
    if (!m) continue;
    const shown = m[3].trim();
    if (shown === message) return m[1] ?? m[2];
    const start = shown.replace(/(?:\.\.\.|…)$/, "").trimEnd();
    if (cutShort && start && message.startsWith(start)) return m[1] ?? m[2];
  }
  return undefined;
};

// git commit's own line: `[main <hash>]`, `[main (root-commit) <hash>]`, `[detached HEAD <hash>]`.
const BRACKET_HASH_RE = /\[(?:detached HEAD|\S+)(?: \(root-commit\))? ([0-9a-f]{7,12})\]/;
const HASH_RANGE_RE = /\b([0-9a-f]{7,12})\.\.([0-9a-f]{7,12})\b/;
// A line that is only a hash (`git rev-parse --short HEAD`), or rtk's `ok <hash>`.
const BARE_HASH_LINE_RE = /^\s*(?:ok\s+)?([0-9a-f]{7,12})\s*$/m;

/**
 * Hash of a lone commit, from its call's output. Only output that ties a
 * hash to the commit counts: a hex run elsewhere (a file name, an id, a
 * number) is not taken, and the commit stays without a hash.
 */
const hashFromOutput = (output: string, message: string): string | undefined =>
  hashForSubject(output, message, true)
    ?? output.match(BRACKET_HASH_RE)?.[1]
    ?? output.match(HASH_RANGE_RE)?.[2]
    ?? output.match(BARE_HASH_LINE_RE)?.[1];

// git commit's own line, with any branch label (`[main (root-commit) <hash>]`), also behind a label a script printed.
const COMMIT_LINE_RE = /\[.*? ([0-9a-f]{4,40})\]\s+(.*)/;
// A `git log --oneline` line, also with `--graph` marks, or rtk's; it can open a JSON string in a script's output.
const LOG_LINE_RE = /(?:^|[:[,]\s*")[\s*|\\/]*(?:ok\s+(?:✓\s+)?)?([0-9a-f]{7,40})\s+(.*)/;
const LOG_REFS_RE = /^\([^)]*\)\s+/;

const shownHash = (hash: string): string | undefined => (hash.length >= 7 && hash.length <= 12 ? hash : undefined);

// The command holds the subject as the shell reads it and a script's output can hold it as JSON: compare without backslashes, and with any run of spaces as one.
const comparable = (text: string): string => text.replace(/\\/g, "").replace(/\s+/g, " ").trim();

/**
 * Finds commits by the output lines that show their subject next to a hash;
 * each line stands for one commit. In a failed call only such a line shows
 * that a commit was made before a later command failed (`git commit ... &&
 * git push`), and in a script's output, that a hash is the commit's.
 */
const commitsNamedIn = (output: string) => {
  const lines = linesOf(output).flatMap((line) => {
    const commit = line.match(COMMIT_LINE_RE);
    const m = commit ?? line.match(LOG_LINE_RE);
    if (!m) return [];
    // As printed, and up to the quote that ends a JSON string.
    const shown = [m[2], m[2].split(/(?<!\\)"/)[0]];
    return [{
      hash: m[1],
      subjects: shown.map(comparable),
      afterRefs: commit ? [] : shown.map((s) => comparable(s.replace(LOG_REFS_RE, ""))),
    }];
  });
  return (subject: string): { hash?: string } | undefined => {
    const wanted = comparable(subject);
    let at = lines.findIndex((l) => l.subjects.includes(wanted));
    // A subject can itself start with a parenthesis, so refs are skipped only when no line shows it as is.
    if (at < 0) at = lines.findIndex((l) => l.afterRefs.includes(wanted));
    return at < 0 ? undefined : { hash: shownHash(lines.splice(at, 1)[0].hash) };
  };
};

/**
 * Extract git commits from bash tool calls (`git commit -m "..."`) and pair
 * with the hash from the call's own result.
 */
export const extractCommits = (input: NormalizedBlock[]): CommitInfo[] => {
  const commits: CommitInfo[] = [];
  // By result: the calls of a script share one, and each of its lines is used once.
  const finders = new Map<object, ReturnType<typeof commitsNamedIn>>();
  // A commit made from a script (a nested bash call) counts too. Its own
  // output is not recorded; the hash is found only if the script printed it.
  for (const b of withNestedCalls(input)) {
    if (b.kind !== "tool_call" || b.name !== "bash") continue;
    const cmd = typeof b.args.command === "string" ? b.args.command : "";
    const segments = commitSegments(cmd);
    if (segments.length === 0) continue;

    const output = b.result?.text ?? "";
    let named = b.result && finders.get(b.result);
    if (!named && (b.result?.isError || b.result?.shared)) {
      named = commitsNamedIn(output);
      finders.set(b.result, named);
    }

    for (const seg of segments) {
      const subject = subjectOf(seg);
      if (!subject?.message) continue;
      const { message, full } = subject;
      const shown = named?.(full);
      // A missing commit misleads less than a false one.
      if (b.result?.isError && !shown) continue;
      // With several commits one output cannot be split reliably, so a hash is taken only when its line names this subject.
      const hash = named
        ? shown?.hash
        : segments.length === 1 ? hashFromOutput(output, message) : hashForSubject(output, message);

      // One entry per commit: the same message seen hashless (`-q` prints no hash) and hashed is one commit, keep the hashed.
      const dup = commits.find((c) => c.message === message && (!c.hash || !hash || c.hash === hash));
      if (!dup) commits.push({ hash, message });
      else if (hash && !dup.hash) dup.hash = hash;
    }
  }

  return commits;
};

export const formatCommits = (commits: CommitInfo[], limit = 8): string[] => {
  const lines: string[] = [];
  const items = commits.slice(-limit); // keep most recent
  for (const c of items) {
    const prefix = c.hash ? `${c.hash}: ` : "";
    lines.push(`${prefix}${c.message}`);
  }
  return lines;
};
