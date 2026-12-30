import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { digest } from "./digest";
import { uuid, type Mirror } from "./history";
import { registry, type Registry } from "./installation";

interface Ticket {
  version: 2;
  job: string;
  parent: string;
  cwd: string;
  project: string;
  slot: number;
  instruction: string;
  digest: string;
}

interface Receipt {
  ticket: Ticket;
  target: string;
  instructionId: string;
  files: string[];
}

function create(path: string, content: string) {
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
}

export function snapshot(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n) throw new Error("Ambiguous Bridge file");
  return [s.dev, s.ino, s.ctimeNs, s.size, createHash("sha256").update(readFileSync(path)).digest("hex")].join(":");
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function instructionId(path: string, target: string, expected: string) {
  let found: string | undefined;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (row.type !== "user") continue;
    if (found || row.sessionId !== target) return;
    const content = row.message?.content;
    const text = Array.isArray(content) && content.length === 1 && content[0].type === "text" ? content[0].text : content;
    if (typeof text === "string" && hash(text) === expected) {
      if (!uuid(row.uuid) || row.isMeta || row.isSidechain || row.message.role !== "user") return;
      found = row.uuid;
    }
  }
  return found;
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

function evidence(p: Paths, sessions: Registry, ticket: Ticket, target: string, current?: Mirror) {
  const { job, parent, cwd, project, slot } = ticket;
  if (ticket.version !== 2 || project !== p.project || cwd !== p.cwd || ![job, parent, target].every(uuid) ||
      new Set([job, parent, target]).size !== 3 || !Number.isSafeInteger(slot) || slot < 2) return;
  if (registry() !== sessions || sessions.writers.has(target)) return;
  if (current ? sessions.states.get(job) !== current : sessions.states.has(job) || sessions.loaded.has(job) || sessions.known.has(job)) return;
  for (const [key, state] of sessions.states) if (key !== job && state.ccSessionId === target) return;
  const paths = [p.log(target), p.pointer(job)];
  const files = paths.map(snapshot);
  const saved = JSON.parse(readFileSync(p.pointer(job), "utf8"));
  if (saved.version !== 1 || saved.cwd !== cwd || saved.ccSessionId !== target) return;
  if (current && (current.ccSessionId !== target || current.cwd !== cwd ||
      !isDeepStrictEqual(saved.uuids, current.uuids) || !isDeepStrictEqual(saved.digests, current.digests))) return;
  if (!Array.isArray(saved.uuids) || !Array.isArray(saved.digests) || saved.digests[slot] !== ticket.digest) return;
  const id = instructionId(p.log(target), target, ticket.instruction);
  if (!id || saved.uuids[slot] !== id || saved.uuids.indexOf(id) !== slot) return;
  return { paths, files, id };
}

function reclaim(p: Paths, sessions: Registry, job: string, current?: Mirror) {
  const closed = p.closed(job);
  const lock = `${closed}.lock`;
  create(lock, "");
  try {
    const { ticket, target, instructionId, files }: Receipt = JSON.parse(readFileSync(closed, "utf8"));
    if (ticket.job !== job || JSON.stringify(ticket) !== readFileSync(p.start(job), "utf8")) return;
    const proof = evidence(p, sessions, ticket, target, current);
    if (!proof || proof.id !== instructionId || !isDeepStrictEqual(proof.files, files)) return;
    for (const file of [...proof.paths, p.start(job), closed]) unlinkSync(file);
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

export function reserve(p: Paths, sessions: Registry, job: string, seed: Mirror,
  plan: { prefixWrite: boolean; forkAt: string; slot: number; instruction: string; seen: Set<string> }) {
  const parent = seed.ccSessionId;
  const before = new Set(readdirSync(p.project));
  if (!absent(p.pointer(job)) || sessions.states.has(job) || sessions.known.has(job) || sessions.loaded.has(job) ||
      sessions.writers.has(parent) || job === parent) return;
  const ticket: Ticket = { version: 2, job, parent, cwd: p.cwd, project: p.project, slot: plan.slot,
    instruction: hash(plan.instruction), digest: digest({ role: "user", content: plan.instruction, timestamp: 0 }) };
  mkdirSync(p.tickets, { recursive: true, mode: 0o700 });
  create(p.start(job), JSON.stringify(ticket));
  sessions.states.set(job, seed);
  sessions.loaded.add(job);
  sessions.known.add(job);
  let inline: string | undefined;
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
      const forks = args.filter(arg => arg === "--fork-session" || arg.startsWith("--fork-session="));
      const target = plan.prefixWrite ? resume : id;
      if (!uuid(target) || target === parent || target === job || before.has(`${target}.jsonl`)) return;
      if (plan.prefixWrite) {
        if (forks.length || id !== undefined || at !== undefined) return;
        inline = instructionId(p.log(target), target, ticket.instruction);
        if (!inline) return;
      } else if (forks.length !== 1 || forks[0] !== "--fork-session" || resume !== parent || at !== plan.forkAt) return;
      return target;
    },
    finish(target: string) {
      const current = sessions.states.get(job);
      if (!current || current === seed) return;
      const proof = evidence(p, sessions, ticket, target, current);
      if (!proof || plan.seen.has(proof.id) || (plan.prefixWrite && proof.id !== inline)) return;
      create(p.closed(job), JSON.stringify({ ticket, target, instructionId: proof.id, files: proof.files } satisfies Receipt));
      reclaim(p, sessions, job, current);
    },
  };
}
