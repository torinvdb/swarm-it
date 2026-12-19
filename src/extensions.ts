import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { SwarmError } from "./errors.js";
import type { Settings } from "./config.js";
import { McpClient, McpTimeout } from "./mcp-client.js";
import type { EffectLedger } from "./effects.js";
import type { Sandbox } from "./sandbox.js";

/**
 * Extensions, all optional and file based:
 *   roles      .swarm-it/roles/*.md and ~/.config/swarm-it/roles/*.md (Markdown with a small front matter)
 *   tools      "tools" in .swarm-it.json: shell commands agents can call, run in the sandbox
 *   MCP        "mcpServers" in .swarm-it.json: MCP servers whose listed tools agents can call
 */

export interface RoleDef {
  name: string;
  description: string;
  /** "worker" roles are assigned to subtasks. "reviewer" roles replace the default review lenses. */
  kind: "worker" | "reviewer";
  instructions: string;
  /** Tool names this role may use. Empty means every tool its subtask mode allows. */
  tools: string[];
  provider?: Settings["provider"];
  model?: string;
  source: string;
}

export interface CommandToolDef {
  description: string;
  /** Shell command run in the sandbox at /work. Arguments arrive as environment variables ARG_<NAME>. */
  command: string;
  /** Argument name to description. */
  args?: Record<string, string>;
}

export interface McpServerDef {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Tools agents may call. Required. ["*"] allows every tool the server lists. */
  tools: string[];
}

export interface Extensions {
  roles: RoleDef[];
  reviewers: RoleDef[];
  tools: Record<string, CommandToolDef>;
  mcpServers: Record<string, McpServerDef>;
}

const NAME = /^[a-z][a-z0-9_-]{0,39}$/;
const BUILT_IN_TOOLS = new Set(["list", "read", "search", "write", "edit", "run", "done"]);

export function loadExtensions(settings: Pick<Settings, "tools" | "mcpServers">, cwd = process.cwd(), home = homedir()): Extensions {
  const roles = new Map<string, RoleDef>();
  for (const dir of [join(home, ".config", "swarm-it", "roles"), join(cwd, ".swarm-it", "roles")]) {
    for (const role of readRoles(dir)) roles.set(role.name, role); // project roles override user roles
  }
  const all = [...roles.values()].sort((a, b) => a.name.localeCompare(b.name));
  const tools = settings.tools ?? {};
  for (const [name, t] of Object.entries(tools)) {
    if (!NAME.test(name) || BUILT_IN_TOOLS.has(name)) {
      throw new SwarmError("config", `Tool name "${name}" is not allowed.`, "Use lowercase letters, digits, - and _, and not a built-in tool name.");
    }
    if (typeof t?.command !== "string" || !t.command.trim() || typeof t.description !== "string") {
      throw new SwarmError("config", `Tool "${name}" needs "description" and "command".`, 'Example: "tools": {"lint": {"description": "Run the linter", "command": "npm run lint"}}');
    }
    for (const arg of Object.keys(t.args ?? {})) {
      if (!/^[a-z][a-z0-9_]*$/.test(arg)) throw new SwarmError("config", `Tool "${name}" argument "${arg}" is not a valid name.`, "Use lowercase letters, digits and _.");
    }
  }
  const mcpServers = settings.mcpServers ?? {};
  for (const [name, m] of Object.entries(mcpServers)) {
    if (!NAME.test(name)) throw new SwarmError("config", `MCP server name "${name}" is not allowed.`, "Use lowercase letters, digits, - and _.");
    if (typeof m?.command !== "string" || !Array.isArray(m.tools) || m.tools.length === 0) {
      throw new SwarmError("config", `MCP server "${name}" needs "command" and a "tools" list.`, 'List the tools agents may call, for example "tools": ["search_issues"], or ["*"] for all.');
    }
  }
  return { roles: all.filter((r) => r.kind === "worker"), reviewers: all.filter((r) => r.kind === "reviewer"), tools, mcpServers };
}

function readRoles(dir: string): RoleDef[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => parseRole(readFileSync(join(dir, f), "utf8"), join(dir, f)));
}

export function parseRole(text: string, source: string): RoleDef {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const meta = m ? parseFrontMatter(m[1]) : {};
  const body = (m ? m[2] : text).trim();
  const name = String(meta.name ?? basename(source, ".md"));
  if (!NAME.test(name)) throw new SwarmError("config", `Role name "${name}" in ${source} is not allowed.`, "Use lowercase letters, digits, - and _.");
  if (!body) throw new SwarmError("config", `Role ${name} in ${source} has no instructions.`, "Write the role's instructions below the front matter.");
  const kind = meta.kind === "reviewer" ? "reviewer" : "worker";
  const tools = Array.isArray(meta.tools) ? meta.tools.map(String) : typeof meta.tools === "string" ? meta.tools.split(",").map((t) => t.trim()).filter(Boolean) : [];
  return {
    name,
    description: String(meta.description ?? body.split("\n")[0]).slice(0, 200),
    kind,
    instructions: body,
    tools,
    ...(meta.provider ? { provider: String(meta.provider) as Settings["provider"] } : {}),
    ...(meta.model ? { model: String(meta.model) } : {}),
    source,
  };
}

/** The subset of YAML front matter roles need: `key: value`, `key: [a, b]` and `key:` followed by `- item` lines. */
export function parseFrontMatter(text: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  let listKey: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && listKey) {
      (out[listKey] as string[]).push(unquote(item[1]));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, value] = kv;
    if (value === "") {
      out[key] = [];
      listKey = key;
    } else if (/^\[.*\]$/.test(value)) {
      out[key] = value.slice(1, -1).split(",").map((v) => unquote(v.trim())).filter(Boolean);
      listKey = undefined;
    } else {
      out[key] = unquote(value.trim());
      listKey = undefined;
    }
  }
  return out;
}

function unquote(v: string): string {
  return /^(["']).*\1$/.test(v) ? v.slice(1, -1) : v;
}

/** A tool beyond the built-in file tools, offered to agents by name. */
export interface AgentTool {
  name: string;
  /** One line for the worker prompt: a JSON example and what the tool does. */
  usage: string;
  /** Command tools need a sandbox. */
  needsSandbox: boolean;
  call(args: Record<string, unknown>, ctx: { root: string; sandbox: Sandbox; timeoutSec: number; readOnly?: boolean; signal?: AbortSignal }): Promise<string>;
}

/** Command tools from settings. Each runs its fixed command in the sandbox; arguments only arrive as ARG_<NAME>. */
export function commandTools(defs: Record<string, CommandToolDef>): AgentTool[] {
  return Object.entries(defs).map(([name, def]) => {
    const argNames = Object.keys(def.args ?? {});
    const example = Object.fromEntries([["tool", name], ...argNames.map((a) => [a, "..."])]);
    const argHelp = argNames.length ? ` Args: ${argNames.map((a) => `${a} (${def.args?.[a]})`).join(", ")}.` : "";
    return {
      name,
      usage: `${JSON.stringify(example)}  ${def.description.replace(/\.$/, "")}.${argHelp}`,
      needsSandbox: true,
      async call(args, ctx) {
        if (!ctx.sandbox.canExec) throw new Error(`Tool ${name} needs a sandbox and none is available.`);
        const exports = argNames.map((a) => `export ARG_${a.toUpperCase()}=${shellQuote(stringify(args[a]))}`);
        const res = await ctx.sandbox.exec(ctx.root, [...exports, def.command].join("; "), ctx.timeoutSec, { readOnly: ctx.readOnly, signal: ctx.signal });
        return `${res.timedOut ? `timed out after ${ctx.timeoutSec}s` : `exit ${res.exitCode}`}\n${res.output}`;
      },
    };
  });
}

export interface McpToolOptions {
  /** server/tool or server/* entries the person allowed to make changes. Everything else that is not read-only is refused. */
  allowEffects?: string[];
  /** Write-ahead record of calls that change things. Required for any allowed effect. */
  ledger?: EffectLedger;
  /** Folder the servers start in. */
  cwd?: string;
}

export function effectAllowed(server: string, tool: string, allow: string[] = []): boolean {
  return allow.includes(`${server}/${tool}`) || allow.includes(`${server}/*`);
}

/** Start each MCP server and wrap its allowed tools. Close the returned clients when the run ends. */
export async function mcpTools(defs: Record<string, McpServerDef>, opts: McpToolOptions = {}): Promise<{ tools: AgentTool[]; clients: McpClient[] }> {
  const clients: McpClient[] = [];
  const tools: AgentTool[] = [];
  try {
    for (const [server, def] of Object.entries(defs)) {
      const client = new McpClient(server, def, opts.cwd);
      clients.push(client);
      await client.start();
      const listed = await client.listTools();
      const allowAll = def.tools.includes("*");
      const missing = allowAll ? [] : def.tools.filter((t) => !listed.some((l) => l.name === t));
      if (missing.length) {
        throw new SwarmError("config", `MCP server "${server}" has no tool named ${missing.join(", ")}.`, `It lists: ${listed.map((l) => l.name).join(", ") || "nothing"}.`);
      }
      for (const t of listed.filter((l) => allowAll || def.tools.includes(l.name))) {
        const name = `mcp__${server}__${t.name}`;
        const props = Object.keys((t.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {});
        const effect = !t.readOnly;
        if (effect && !effectAllowed(server, t.name, opts.allowEffects)) continue; // default deny: never offered
        tools.push({
          name,
          usage: `{"tool": "${name}", "args": {${props.map((p) => `"${p}": ...`).join(", ")}}}  ${(t.description ?? "").split("\n")[0].slice(0, 200)}${effect ? " (changes things outside the run; each input runs at most once)" : ""}`,
          needsSandbox: false,
          call: async (args, ctx) => {
            const input = (args.args as Record<string, unknown> | undefined) ?? {};
            if (!effect) return client.callTool(t.name, input, ctx.signal);
            if (!opts.ledger) throw new Error(`${server}/${t.name} changes things and this run has no effect record.`);
            const key = opts.ledger.begin(server, t.name, input);
            try {
              const out = await client.callTool(t.name, input, ctx.signal);
              opts.ledger.end(key, out.startsWith("ERROR:") ? "error" : "ok");
              return out;
            } catch (err) {
              const unknown = !(err instanceof McpTimeout) || err.sent;
              opts.ledger.end(key, unknown ? "unknown" : "error", (err as Error).message);
              throw err;
            }
          },
        });
      }
    }
  } catch (err) {
    for (const c of clients) c.close();
    throw err;
  }
  return { tools, clients };
}

/** The tools a role may use. An empty allowlist means all of them. */
export function allowedTools<T extends { name: string }>(tools: T[], role?: RoleDef): T[] {
  if (!role || role.tools.length === 0) return tools;
  return tools.filter((t) => role.tools.includes(t.name) || role.tools.some((p) => p.endsWith("*") && t.name.startsWith(p.slice(0, -1))));
}

function stringify(v: unknown): string {
  if (v === undefined || v === null) return "";
  return typeof v === "string" ? v : JSON.stringify(v);
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
