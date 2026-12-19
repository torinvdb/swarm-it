#!/usr/bin/env node
// Run swarm-it straight from a clone: `node scripts/swarm-it.mjs <command> [args]`.
// Builds on first use and again after source changes. Build output goes to stderr,
// so `node scripts/swarm-it.mjs mcp` keeps stdout clean for the MCP protocol.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "src", "cli.js");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function newestSource() {
  let newest = statSync(join(root, "package.json")).mtimeMs;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts")) newest = Math.max(newest, statSync(p).mtimeMs);
    }
  };
  walk(join(root, "src"));
  return newest;
}

function run(args) {
  const res = spawnSync(npm, args, { cwd: root, stdio: ["ignore", process.stderr, process.stderr], shell: process.platform === "win32" });
  if (res.status !== 0) {
    process.stderr.write(`swarm-it: \`npm ${args.join(" ")}\` failed in ${root}. Run it there to see why.\n`);
    process.exit(res.status ?? 1);
  }
}

if (!existsSync(cli) || statSync(cli).mtimeMs < newestSource()) {
  process.stderr.write("swarm-it: building from source (first run or source changed)...\n");
  if (!existsSync(join(root, "node_modules", "typescript"))) run(["install", "--no-audit", "--no-fund", "--loglevel=error"]);
  run(["run", "build", "--silent"]);
}

const res = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(res.status ?? 1);
