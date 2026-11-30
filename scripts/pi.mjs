import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [arm, ...args] = process.argv.slice(2);
if (arm !== "vanilla" && arm !== "vcc") {
  throw new Error("Expected a Pi profile: vanilla or vcc");
}

const root = fileURLToPath(new URL("../", import.meta.url));
const agentDir = join(root, ".bench", "pi");
const packageDir = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
const env = {
  ...process.env,
  PI_CODING_AGENT_DIR: agentDir,
  PI_CODING_AGENT_SESSION_DIR: join(agentDir, "sessions", arm),
  PI_VCC_CONFIG_PATH: join(agentDir, "pi-vcc-config.json"),
  PI_SKIP_VERSION_CHECK: "1",
};
delete env.PI_PACKAGE_DIR;

const flags = [
  "--no-approve",
  "--no-extensions",
  "--no-mcp",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
];
if (arm === "vcc") {
  flags.push("--extension", fileURLToPath(import.meta.resolve("@sting8k/pi-vcc")));
}

const pi = spawn(process.execPath, [join(packageDir, manifest.bin.pi), ...flags, ...args], {
  cwd: root,
  env,
  stdio: "inherit",
});
pi.on("exit", (code) => { process.exitCode = code ?? 1; });
pi.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
