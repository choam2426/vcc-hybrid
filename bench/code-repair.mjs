import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const upstream = join(root, ".bench", "cb-repair", "upstream");
const upstreamRevision = "9dd9a3f5a91b2de5acdf56cee2fc0a4d16dcefc5";
const baseImage = "vcc-compact-repair:9dd9a3f";
const dockerfile = join(root, "bench", "code-repair.Dockerfile");
const docker = (args, options) => execFileSync("docker", args, { stdio: "inherit", ...options });

const args = process.argv.slice(2);
const outFlag = args.indexOf("--out");
const out = outFlag >= 0 ? resolve(args.splice(outFlag, 2)[1])
  : join(root, ".bench", `code-repair-${new Date().toISOString().replace(/[:.]/g, "-")}`);
mkdirSync(out, { recursive: true });

// The agent can reach the network for the model API. Upstream fixes are reachable from GitHub (issues, PRs, patches)
// and PyPI (fixed releases), so those hosts resolve to nowhere inside the container.
const blockedHosts = ["github.com", "api.github.com", "raw.githubusercontent.com", "codeload.github.com",
  "objects.githubusercontent.com", "patch-diff.githubusercontent.com", "gist.github.com", "gist.githubusercontent.com",
  "pypi.org", "pypi.python.org", "files.pythonhosted.org"];

const provider = "openai";
const authPath = join(root, ".bench", "pi", "auth.json");
const authVolume = "vcc-code-repair-auth";

if (execFileSync("git", ["-C", upstream, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== upstreamRevision) {
  throw new Error(`Expected Compact-Bench ${upstreamRevision} in ${upstream}`);
}
try {
  execFileSync("docker", ["image", "inspect", baseImage], { stdio: "ignore" });
} catch {
  docker(["build", "-t", baseImage, upstream]);
}

const context = mkdtempSync(join(tmpdir(), "code-repair-"));
let image;
try {
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(join(root, file), join(context, file));
  copyFileSync(dockerfile, join(context, "Dockerfile"));
  const hash = createHash("sha256");
  for (const file of ["package-lock.json", "Dockerfile"]) hash.update(readFileSync(join(context, file)));
  image = `vcc-code-repair:${hash.digest("hex").slice(0, 12)}`;
  docker(["build", "-t", image, context]);
} finally {
  rmSync(context, { recursive: true, force: true });
}

function volumeCredential() {
  try {
    return JSON.parse(execFileSync("docker", ["run", "--rm", "--entrypoint", "cat", "-v", `${authVolume}:/secrets`, image, "/secrets/auth.json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))[provider];
  } catch {
    return undefined;
  }
}

function keepNewest(candidate) {
  const stored = JSON.parse(readFileSync(authPath, "utf8"));
  if (candidate && candidate.expires > (stored[provider]?.expires ?? 0)) {
    writeFileSync(authPath, `${JSON.stringify({ ...stored, [provider]: candidate }, null, 2)}\n`);
  }
  return JSON.parse(readFileSync(authPath, "utf8"))[provider];
}

const credential = keepNewest(volumeCredential());
if (!credential) throw new Error(`No ${provider} credentials in ${authPath}`);
console.log(`Code repair output: ${out}`);
const child = spawn("docker", ["run", "--rm", "-i", "--init",
  "-v", "vcc-code-repair-cache:/cache",
  "-v", `${authVolume}:/secrets`,
  "-v", `${join(root, "bench")}:/app/bench:ro`,
  "-v", `${out}:/out`,
  ...blockedHosts.flatMap((host) => ["--add-host", `${host}:0.0.0.0`]),
  image, ...args], { stdio: ["pipe", "inherit", "inherit"] });
child.stdin.end(JSON.stringify({ [provider]: credential }));
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
  keepNewest(volumeCredential());
});
