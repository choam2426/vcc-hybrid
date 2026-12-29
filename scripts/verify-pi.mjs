import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import manifest from "../package.json" with { type: "json" };

const agent = "@earendil-works/pi-coding-agent";
const packages = [agent, "@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-tui"];
const pinned = manifest.devDependencies[agent];

export function piVersions(published) {
  const versions = published.filter((version) => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    return match && (Number(match[1]) > 1 || (match[1] === "1" && Number(match[2]) >= 10));
  });
  for (const required of ["1.10.0", "1.11.0", pinned]) {
    assert.ok(versions.includes(required), `Missing Pi ${required} in npm releases`);
  }
  return [...versions.filter((version) => version !== pinned), pinned];
}

function check(version) {
  const cli = resolve("node_modules", agent, "dist/cli.js");
  const env = { ...process.env, PI_CLI_PATH: cli };
  delete env.PI_PACKAGE_DIR;

  function npm(...args) {
    execFileSync(process.execPath, [process.env.npm_execpath, ...args], { env, stdio: "inherit" });
  }

  console.log(`\nChecking Pi ${version}`);
  npm("ci");
  if (version !== pinned) {
    npm("install", "--no-save", "--ignore-scripts", ...packages.map((name) => `${name}@${version}`));
  }
  for (const name of packages) {
    const installed = JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8"));
    assert.equal(installed.version, version, `Installed ${name}`);
    console.log(`${name}@${installed.version}`);
  }
  const actual = execFileSync(process.execPath, [cli, "--version"], { env, encoding: "utf8" }).trim();
  assert.equal(actual, version, "Pi CLI version");
  console.log(`Pi CLI ${actual} (${cli})`);
  npm("run", "typecheck");
  npm("test");
  execFileSync(process.execPath, ["test/e2e/live-request.mjs"], { env, stdio: "inherit" });
}

if (import.meta.main) {
  const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(agent)}`, {
    headers: { accept: "application/vnd.npm.install-v1+json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Cannot list Pi releases: npm returned HTTP ${response.status}`);
  const versions = piVersions(Object.keys((await response.json()).versions));
  console.log("Stable Pi releases under test:", versions.join(", "));
  const failed = [];
  for (const version of versions) {
    try {
      check(version);
    } catch (error) {
      console.error(`Pi ${version} failed:`, error);
      failed.push(version);
    }
  }
  if (failed.length) {
    console.error("Failed Pi versions:", failed.join(", "));
    process.exitCode = 1;
  }
}
