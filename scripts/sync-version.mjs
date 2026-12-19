// Runs from `npm version`: copies the new package.json version into server.json and the plugin manifest.
import { readFileSync, writeFileSync } from "node:fs";

const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const write = (p, v) => writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
const { version } = read("package.json");

const server = read("server.json");
server.version = version;
for (const p of server.packages) p.version = version;
write("server.json", server);

const plugin = read("plugin/.claude-plugin/plugin.json");
plugin.version = version;
write("plugin/.claude-plugin/plugin.json", plugin);

console.log(`version ${version}: server.json, plugin.json`);
