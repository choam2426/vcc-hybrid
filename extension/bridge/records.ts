import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { uuid, type Mirror } from "./history";
import { registry, type Registry } from "./installation";

interface Ticket {
  job: string;
  parent: string;
  copy: string;
  owner: string;
  cwd: string;
  project: string;
  original: string;
}

interface Receipt {
  ticket: Ticket;
  target: string;
  copyOnly: boolean;
  files: string[];
}

function create(path: string, content: string) {
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
}

function snapshot(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n) throw new Error("Ambiguous Bridge file");
  return [s.dev, s.ino, s.ctimeNs, s.size, createHash("sha256").update(readFileSync(path)).digest("hex")].join(":");
}

function marked(path: string, session: string, owner: string) {
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (row.uuid) return row.type === "user" && row.uuid === owner && row.sessionId === session;
  }
  return false;
}

/** Claude's per-project directory and the Bridge's Pi-id pointer.
 * https://github.com/elidickinson/pi-claude-bridge/blob/d4d0d217/src/session-store.ts
 * https://www.npmjs.com/package/cc-session-io/v/0.4.2
 */
export function paths(cwd: string) {
  const normalized = realpathSync(cwd).normalize("NFC");
  let slug = normalized.replace(/[^a-zA-Z0-9]/g, "-");
  if (slug.length > 200) {
    let h = 0;
    for (let i = 0; i < normalized.length; i++) h = (31 * h + normalized.charCodeAt(i)) | 0;
    slug = `${slug.slice(0, 200)}-${Math.abs(h).toString(36)}`;
  }
  const project = realpathSync(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects", slug));
  const dir = getAgentDir();
  const tickets = join(dir, "vcc-hybrid", "bridge");
  return {
    project, tickets, cwd,
    log: (id: string) => join(project, `${id}.jsonl`),
    pointer: (id: string) => join(dir, "claude-bridge", "sessions", `s-${createHash("sha256").update(id, "utf16le").digest("hex")}.json`),
    start: (id: string) => join(tickets, `${id}.start`),
    closed: (id: string) => join(tickets, `${id}.closed`),
  };
}

type Paths = ReturnType<typeof paths>;
const absent = (path: string) => !lstatSync(path, { throwIfNoEntry: false });

function evidence(p: Paths, sessions: Registry, ticket: Ticket, target: string, copyOnly: boolean) {
  const { job, parent, copy, owner, cwd, project, original } = ticket;
  if (project !== p.project || cwd !== p.cwd || ![job, parent, copy, owner, target].every(uuid) ||
      new Set([job, parent, copy, owner]).size !== 4 || [parent, job, owner].includes(target)) return;
  if (registry() !== sessions || sessions.writers.has(target) || sessions.writers.has(copy)) return;
  for (const [key, state] of sessions.states) {
    if (key !== job && [copy, target].includes(state.ccSessionId)) return;
  }
  const pointer = p.pointer(job);
  const files = [p.log(copy)];
  if (copyOnly) {
    if (target === copy || !absent(pointer) || !absent(p.log(target))) return;
  } else {
    const saved = JSON.parse(readFileSync(pointer, "utf8"));
    if (saved.version !== 1 || saved.cwd !== cwd || saved.ccSessionId !== target) return;
    if (target !== copy) files.push(p.log(target));
    files.push(pointer);
  }
  const stamps = files.map(snapshot);
  if ((target !== copy && stamps[0] !== original) || !marked(p.log(copy), copy, owner) ||
      (!copyOnly && !marked(p.log(target), target, owner))) return;
  return { files, stamps };
}

function reclaim(p: Paths, sessions: Registry, job: string, current?: Mirror) {
  const closed = p.closed(job);
  const lock = `${closed}.lock`;
  create(lock, "");
  try {
    const { ticket, target, copyOnly, files }: Receipt = JSON.parse(readFileSync(closed, "utf8"));
    if (ticket.job !== job || JSON.stringify(ticket) !== readFileSync(p.start(job), "utf8")) return;
    if (current ? sessions.states.get(job) !== current : sessions.states.has(job) || sessions.loaded.has(job) || sessions.known.has(job)) return;
    const proof = evidence(p, sessions, ticket, target, copyOnly);
    if (!proof || JSON.stringify(proof.stamps) !== JSON.stringify(files)) return;
    for (const file of [...proof.files, p.start(job), closed]) unlinkSync(file);
    if (current) {
      sessions.states.delete(job);
      sessions.loaded.delete(job);
      sessions.known.delete(job);
    }
  } finally {
    unlinkSync(lock);
  }
}

export function recheck(cwd: string) {
  try {
    const sessions = registry();
    if (!sessions) return;
    const p = paths(cwd);
    for (const name of readdirSync(p.tickets)) {
      const job = name.slice(0, -7);
      if (name.endsWith(".closed") && uuid(job)) {
        try { reclaim(p, sessions, job); } catch {}
      }
    }
  } catch {}
}

export function reserve(p: Paths, sessions: Registry, job: string, parent: string, seed: Mirror, content: string) {
  const copy = seed.ccSessionId;
  const owner = seed.uuids[0];
  const before = new Set(readdirSync(p.project));
  if (!absent(p.pointer(job)) || sessions.states.has(job) || sessions.known.has(job) || sessions.loaded.has(job) ||
      sessions.writers.has(copy) || [...sessions.states.values()].some(s => s.ccSessionId === copy)) return;
  mkdirSync(p.tickets, { recursive: true, mode: 0o700 });
  create(p.log(copy), content);
  const ticket: Ticket = { job, parent, copy, owner, cwd: p.cwd, project: p.project, original: snapshot(p.log(copy)) };
  create(p.start(job), JSON.stringify(ticket));
  sessions.states.set(job, seed);
  sessions.loaded.add(job);
  sessions.known.add(job);
  return {
    target(args: string[]) {
      const flag = (key: string) => {
        const matches = args.filter(arg => arg === key || arg.startsWith(`${key}=`));
        if (matches.length > 1 || matches[0] === key) throw new Error("Ambiguous Bridge invocation");
        return matches[0]?.slice(key.length + 1);
      };
      const resume = flag("--resume");
      const id = flag("--session-id");
      const at = flag("--resume-session-at");
      const fork = args.includes("--fork-session");
      const target = fork ? id : resume;
      if (!uuid(target) || target === parent || before.has(`${target}.jsonl`)) return;
      if (fork ? resume !== copy || at !== seed.uuids.at(-1) || target === copy : id || at || !marked(p.log(target), target, owner)) return;
      return target;
    },
    finish(target: string, aborted: boolean) {
      const current = sessions.states.get(job);
      if (!current) return;
      const copyOnly = absent(p.pointer(job));
      if (copyOnly ? !aborted || current !== seed : current.ccSessionId !== target) return;
      const proof = evidence(p, sessions, ticket, target, copyOnly);
      if (!proof) return;
      create(p.closed(job), JSON.stringify({ ticket, target, copyOnly, files: proof.stamps } satisfies Receipt));
      reclaim(p, sessions, job, current);
    },
  };
}
