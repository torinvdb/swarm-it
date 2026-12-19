import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { SwarmError } from "./errors.js";
import type { McpServerDef } from "./extensions.js";
import { VERSION } from "./version.js";

/** Minimal MCP client over stdio for calling tools. Speaks 2026-07-28 and falls back to the initialize handshake. */

export interface McpTool {
  name: string;
  description: string;
  inputSchema: unknown;
}

const LEGACY_VERSION = "2025-06-18";
const MODERN_VERSION = "2026-07-28";
const CALL_TIMEOUT_MS = 120_000;

export class McpClient {
  readonly name: string;
  private readonly def: McpServerDef;
  private proc?: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private modern = true;
  private stderr = "";

  constructor(name: string, def: McpServerDef) {
    this.name = name;
    this.def = def;
  }

  async start(): Promise<void> {
    const proc = spawn(this.def.command, this.def.args ?? [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...(this.def.env ?? {}) } });
    this.proc = proc;
    proc.stderr?.on("data", (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-4000);
    });
    proc.on("error", (err) => this.failAll(err));
    proc.on("exit", () => this.failAll(new Error(`MCP server ${this.name} exited. ${this.stderr.trim().split("\n").slice(-3).join(" ")}`)));
    const rl = createInterface({ input: proc.stdout! });
    rl.on("line", (line) => {
      let msg: { id?: number; result?: unknown; error?: { code: number; message: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const p = msg.id !== undefined ? this.pending.get(msg.id) : undefined;
      if (!p) return;
      this.pending.delete(msg.id!);
      clearTimeout(p.timer);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
      else p.resolve(msg.result);
    });
    try {
      await this.request("server/discover", {}, 15_000);
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code !== -32601 && code !== -32022 && code !== -32600) throw this.startError(err);
      this.modern = false;
      try {
        await this.request("initialize", { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: "swarm-it", version: VERSION } }, 15_000);
        this.notify("notifications/initialized");
      } catch (e) {
        throw this.startError(e);
      }
    }
  }

  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    do {
      const res = (await this.request("tools/list", cursor ? { cursor } : {})) as { tools?: McpTool[]; nextCursor?: string };
      tools.push(...(res.tools ?? []));
      cursor = res.nextCursor;
    } while (cursor);
    return tools.map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const res = (await this.request("tools/call", { name, arguments: args })) as { content?: { type: string; text?: string }[]; isError?: boolean; structuredContent?: unknown };
    const text = (res.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type} content]`)).join("\n");
    const body = text || (res.structuredContent !== undefined ? JSON.stringify(res.structuredContent) : "");
    return res.isError ? `ERROR: ${body}` : body;
  }

  close(): void {
    this.proc?.stdin?.end();
    this.proc?.kill();
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = CALL_TIMEOUT_MS): Promise<unknown> {
    const id = this.nextId++;
    const meta = this.modern ? { _meta: { "io.modelcontextprotocol/protocolVersion": MODERN_VERSION, "io.modelcontextprotocol/clientInfo": { name: "swarm-it", version: VERSION }, "io.modelcontextprotocol/clientCapabilities": {} } } : {};
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP server ${this.name} did not answer ${method} in ${timeoutMs / 1000}s.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, ...meta } }) + "\n");
    });
  }

  private notify(method: string): void {
    this.proc?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  }

  private failAll(err: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private startError(err: unknown): SwarmError {
    return new SwarmError(
      "config",
      `MCP server ${this.name} did not start: ${(err as Error).message}`,
      `Check "mcpServers.${this.name}" in .swarm-it.json. Its stderr: ${this.stderr.trim().slice(-300) || "(empty)"}`,
    );
  }
}
