import { createHash } from "node:crypto";
import { LOCAL_SERVERS, passiveProvider, type ProviderName, type Settings } from "./config.js";
import { SwarmError } from "./errors.js";
import type { Extensions } from "./extensions.js";
import type { Target } from "./workspace.js";

/**
 * Everything a run could reach outside its own run folder, worked out before anything is started:
 * no model call, no network, no subprocess. The person approves this list, and the approval is a hash
 * of it, so a changed endpoint, server or tool needs a fresh approval.
 */
export type RouteKind = "model" | "review-model" | "role-model" | "provider-probe" | "target-fetch" | "image-pull" | "telemetry" | "host-tool" | "agent-network";

export interface Route {
  kind: RouteKind;
  /** Short label, for example the provider or server name. */
  name: string;
  /** URL, command or image. */
  endpoint: string;
  /** Stays on this machine. */
  local: boolean;
  note?: string;
}

const ANTHROPIC_URL = "https://api.anthropic.com";
const OPENAI_URL = "https://api.openai.com/v1";

function modelRoute(kind: RouteKind, label: string, provider: ProviderName | undefined, baseUrl: string | undefined, model: string | undefined, env: NodeJS.ProcessEnv, localOnly: boolean): Route[] {
  const name = provider ?? passiveProvider(env, localOnly);
  const tag = (p: string) => `${label}${model ? ` ${p}/${model}` : ` ${p}`}`;
  switch (name) {
    case undefined:
      return Object.entries(LOCAL_SERVERS).map(([n, url]) => ({ kind: "provider-probe", name: n, endpoint: url as string, local: true, note: "probed to find a running local model server" }));
    case "offline":
      return [{ kind, name: tag("offline"), endpoint: "none", local: true, note: "no model; placeholder output" }];
    case "anthropic": {
      const url = baseUrl ?? env.ANTHROPIC_BASE_URL ?? ANTHROPIC_URL;
      return [{ kind, name: tag("anthropic"), endpoint: url, local: isLoopback(url) }];
    }
    case "openai": {
      const url = baseUrl ?? env.OPENAI_BASE_URL ?? OPENAI_URL;
      return [{ kind, name: tag("openai"), endpoint: url, local: isLoopback(url) }];
    }
    case "ollama":
    case "lmstudio": {
      const url = baseUrl ?? (LOCAL_SERVERS[name] as string);
      return [{ kind, name: tag(name), endpoint: url, local: isLoopback(url) }];
    }
  }
}

export function routeInventory(s: Settings, ext: Extensions, target: Target, env: NodeJS.ProcessEnv = process.env): Route[] {
  const routes: Route[] = [...modelRoute("model", "worker", s.provider, s.baseUrl, s.model, env, s.localOnly)];
  if (s.reviewProvider || s.reviewModel || s.reviewBaseUrl) {
    routes.push(...modelRoute("review-model", "review", s.reviewProvider ?? s.provider, s.reviewBaseUrl ?? (s.reviewProvider ? undefined : s.baseUrl), s.reviewModel, env, s.localOnly));
  }
  for (const role of [...ext.roles, ...ext.reviewers]) {
    if (!role.provider && !role.model) continue;
    routes.push(...modelRoute("role-model", `role ${role.name}`, role.provider ?? s.provider, role.provider ? undefined : s.baseUrl, role.model, env, s.localOnly));
  }
  if (target.kind === "url" || target.kind === "git") routes.push({ kind: "target-fetch", name: target.kind, endpoint: target.ref, local: false });
  if (s.sandbox !== "none" && !s.localOnly) routes.push({ kind: "image-pull", name: "docker", endpoint: s.image, local: false, note: "pulled only if missing" });
  if (s.network) routes.push({ kind: "agent-network", name: "sandbox", endpoint: "any", local: false, note: "agents' commands can reach the network" });
  if (s.otlp) routes.push({ kind: "telemetry", name: "otlp", endpoint: s.otlp, local: isLoopback(s.otlp) });
  if (s.mcp) {
    for (const [name, def] of Object.entries(ext.mcpServers)) {
      const effects = s.allowEffects.filter((e) => e.startsWith(`${name}/`));
      routes.push({
        kind: "host-tool",
        name,
        endpoint: [def.command, ...(def.args ?? [])].join(" "),
        local: false,
        note: `runs on this machine outside the sandbox; tools ${def.tools.join(", ")}; changes allowed: ${effects.length ? effects.join(", ") : "none"}`,
      });
    }
  }
  return routes;
}

/** Hash of the routes. Any change to an endpoint, server or allowed effect changes it. */
export function grantHash(routes: Route[]): string {
  const canonical = routes.map((r) => [r.kind, r.name, r.endpoint, r.note ?? ""].join("\u0000")).sort().join("\n");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

/** Local-only runs: every model route on loopback, and nothing else that leaves the machine. */
export function assertLocalOnly(routes: Route[]): void {
  const bad = routes.filter((r) => !r.local || r.kind === "host-tool" || r.kind === "telemetry" || r.kind === "target-fetch" || r.kind === "agent-network");
  if (bad.length) {
    throw new SwarmError(
      "config",
      `--local-only refuses: ${bad.map((r) => `${r.kind} ${r.name} (${r.endpoint})`).join("; ")}.`,
      "Point every model at a server on localhost (for example --provider ollama), use a local folder target, and drop --otlp, --mcp and --network.",
    );
  }
}

export function renderRoutes(routes: Route[], grant: string): string {
  const lines = routes.map((r) => `  ${r.local ? "local " : "remote"}  ${r.kind.padEnd(14)} ${r.name}: ${r.endpoint}${r.note ? `  (${r.note})` : ""}`);
  return [`This run may reach (approval ${grant}):`, ...lines].join("\n");
}
