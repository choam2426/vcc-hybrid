import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Mirror } from "./history";

export interface Registry {
  states: Map<string, Mirror>;
  loaded: Set<string>;
  known: Set<string>;
  writers: Map<string, Promise<void>>;
}

const key = "claude-bridge";
const shared = (name: string): unknown => Reflect.get(globalThis, Symbol.for(`${key}:${name}`));

export function registry(): Registry | undefined {
  const value = shared("sessionRegistry") as Registry | undefined;
  if (value?.states instanceof Map && value.known instanceof Set && value.loaded instanceof Set && value.writers instanceof Map) return value;
}

/** Only the direct, bundled CLI has an observable lifetime. Never import the extension again.
 * https://github.com/elidickinson/pi-claude-bridge/blob/d4d0d217/src/index.ts#L2479-L2504
 */
export function installation(pi: ExtensionAPI, ctx: ExtensionContext, session: string) {
  const { model, modelRegistry, cwd } = ctx;
  if (model?.provider !== key || model.api !== key || model.baseUrl !== key || cwd !== process.cwd()) return;
  const config = modelRegistry.getRegisteredProviderConfig(key);
  if (config?.api !== key || config.baseUrl !== key || config.apiKey !== "not-used" ||
      typeof config.streamSimple !== "function" || config.streamSimple !== shared("activeStreamSimple")) return;
  // Pi can lower its effective window without changing the provider registration.
  const matches = config.models?.filter(m => m.id === model.id);
  if (matches?.length !== 1 || !("contextWindow" in matches[0])) return;
  const registered = matches[0].contextWindow;
  if (!Number.isSafeInteger(registered) || !Number.isSafeInteger(model.contextWindow) ||
      model.contextWindow <= 0 || model.contextWindow > registered) return;
  const sessions = registry();
  const cwds = shared("sessionCwds");
  if (!sessions || !(cwds instanceof Map) || cwds.get(session) !== cwd || !sessions.loaded.has(session) || !sessions.known.has(session)) return;
  const settings = pi.getSettings();
  const packages = (settings.packages ?? []).map(p => typeof p === "string" ? p : p.source).filter(p => p.includes(key));
  if (packages.length !== 1 || settings.extensions?.some(path => path.includes(key))) return;
  const dir = getAgentDir();
  const location = join("npm", "node_modules", "pi-claude-bridge");
  if (lstatSync(join(cwd, CONFIG_DIR_NAME, location), { throwIfNoEntry: false })) return;
  const root = realpathSync(join(dir, location));
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (!["npm:pi-claude-bridge", `npm:pi-claude-bridge@${manifest.version}`].includes(packages[0]) ||
      manifest.name !== "pi-claude-bridge" || !["0.13.3", "0.13.4"].includes(manifest.version) ||
      manifest.repository?.url !== "git+https://github.com/elidickinson/pi-claude-bridge.git" ||
      JSON.stringify(manifest.pi?.extensions) !== '["./src/index.ts"]') return;
  const file = join(dir, "claude-bridge.json");
  const options = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).provider : undefined;
  if (options?.pathToClaudeCodeExecutable !== undefined || options?.strictMcpConfig === false) return;
  const sdk = "@anthropic-ai/claude-agent-sdk";
  const resolve = createRequire(realpathSync(join(root, "src", "index.ts"))).resolve;
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  const sdkRequire = createRequire(resolve(sdk));
  const names = process.platform === "linux" ? ["", "-musl"] : [""];
  const binaries = names.flatMap(suffix => {
    try { return [sdkRequire.resolve(`${sdk}-${process.platform}-${process.arch}${suffix}/${exe}`)]; }
    catch { return []; }
  });
  if (binaries.length !== 1) return;
  const binary = realpathSync(binaries[0]);
  if (!statSync(binary).isFile()) return;
  return { sessions, binary, version: manifest.version as string };
}
