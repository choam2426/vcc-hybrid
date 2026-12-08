import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
/** The Pi under test: the pinned development dependency, or another install named by PI_CLI_PATH. */
export const cliPath = process.env.PI_CLI_PATH ?? join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "cli.js");

/** The bench's own OpenAI login, kept apart from the user's Pi so token refreshes do not collide. */
const benchAuthPath = join(root, ".bench", "pi", "auth.json");
const userAuthPath = join(homedir(), ".pi", "agent", "auth.json");

/** Where each provider's credentials and provider package come from. */
const providers = {
  openai: { auth: benchAuthPath },
  "ollama-cloud": { auth: userAuthPath, install: "npm:pi-ollama-cloud" },
  "claude-bridge": { auth: userAuthPath, install: "npm:pi-claude-bridge" },
};

export const packageManifest = {
  name: "vcc-hybrid",
  version: "0.1.0",
  description: "Compaction for Pi that keeps a rewritten state index next to the pi-vcc summary",
  license: "MIT",
  keywords: ["pi-package"],
  pi: { extensions: ["./extension/index.ts"] },
  peerDependencies: {
    "@earendil-works/pi-agent-core": "*",
    "@earendil-works/pi-ai": "*",
    "@earendil-works/pi-coding-agent": "*",
    "@earendil-works/pi-tui": "*",
    typebox: "*",
  },
};

const license = `MIT License

Copyright (c) 2026 choam2426

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

export function stagePackage(dir) {
  mkdirSync(dir, { recursive: true });
  cpSync(join(root, "extension"), join(dir, "extension"), { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(packageManifest, null, 2)}\n`);
  writeFileSync(join(dir, "LICENSE"), license);
  return dir;
}

function pi(agentDir, args) {
  return execFileSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_SKIP_VERSION_CHECK: "1" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Writes credentials for `providerNames` before installing; the caller removes them. */
export function prepareAgent(dir, { packageDir, providerNames, settings = {} }) {
  mkdirSync(dir, { recursive: true });
  const auth = {};
  for (const name of providerNames) {
    const source = providers[name];
    if (!source) throw new Error(`No credentials source for provider ${name}`);
    const entry = JSON.parse(readFileSync(source.auth, "utf8"))[name];
    if (!entry) throw new Error(`${source.auth} has no ${name} credentials`);
    auth[name] = entry;
  }
  writeFileSync(join(dir, "auth.json"), JSON.stringify(auth, null, 2), { mode: 0o600 });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ quietStartup: true, ...settings }, null, 2));
  const installed = [pi(dir, ["install", packageDir])];
  for (const name of providerNames) {
    if (providers[name].install) installed.push(pi(dir, ["install", providers[name].install]));
  }
  return installed.join("");
}

export function updateSettings(agentDir, update) {
  const path = join(agentDir, "settings.json");
  const current = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify(update(current), null, 2));
}

/** Copy a refreshed OpenAI login back so the bench login stays valid. */
export function returnCredentials(agentDir) {
  const path = join(agentDir, "auth.json");
  if (!existsSync(path)) return;
  const used = JSON.parse(readFileSync(path, "utf8")).openai;
  if (!used) return;
  const bench = JSON.parse(readFileSync(benchAuthPath, "utf8"));
  if ((used.expires ?? 0) > (bench.openai?.expires ?? 0)) {
    writeFileSync(benchAuthPath, JSON.stringify({ ...bench, openai: used }, null, 2), { mode: 0o600 });
  }
}

/** Pi processes started and not yet stopped. */
export const running = new Set();

/** One Pi process in RPC mode, with everything it reported kept for checks and review. */
export class PiSession {
  constructor({ agentDir, cwd, sessionDir, model, thinking, args = [] }) {
    this.events = [];
    this.notes = [];
    this.client = new RpcClient({
      cliPath,
      cwd,
      env: { PI_CODING_AGENT_DIR: agentDir, PI_SKIP_VERSION_CHECK: "1" },
      provider: model.provider,
      model: model.id,
      args: ["--session-dir", sessionDir, ...(thinking ? ["--thinking", thinking] : []), ...args],
    });
  }

  async start() {
    running.add(this);
    await this.client.start();
    this.client.onEvent((event) => {
      this.events.push(event);
      if (event.type === "extension_ui_request" && event.method === "notify") {
        this.notes.push({ message: event.message, level: event.notifyType ?? "info" });
      }
    });
    return this;
  }

  /** Send a prompt and wait until Pi will not continue on its own. */
  async say(message, timeoutMs = 900_000) {
    const from = this.events.length;
    const settled = this.waitFor((e) => e.type === "agent_settled", from, timeoutMs);
    const disposition = await this.client.prompt(message);
    if (disposition?.disposition !== "handled") await settled;
    return this.events.slice(from);
  }

  waitFor(match, from = this.events.length, timeoutMs = 900_000) {
    return new Promise((resolvePromise, reject) => {
      const found = this.events.slice(from).find(match);
      if (found) return resolvePromise(found);
      const timer = setTimeout(() => { stop(); reject(new Error(`Timed out waiting for event after ${timeoutMs} ms`)); }, timeoutMs);
      const stop = this.client.onEvent((event) => {
        if (!match(event)) return;
        clearTimeout(timer);
        stop();
        resolvePromise(event);
      });
    });
  }

  lastAnswer() {
    return this.client.getLastAssistantText();
  }

  async entries() {
    return (await this.client.getEntries()).entries;
  }

  async compactions() {
    return (await this.entries()).filter((e) => e.type === "compaction");
  }

  async stop() {
    try {
      await this.client.stop();
    } finally {
      running.delete(this);
    }
  }
}
