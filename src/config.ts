import type { CommandToolDef, McpServerDef } from "./extensions.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SwarmError } from "./errors.js";
import * as log from "./log.js";
import { AnthropicProvider, DEFAULT_ANTHROPIC_MODEL } from "./providers/anthropic.js";
import { OfflineProvider } from "./providers/offline.js";
import { listModels, OpenAICompatibleProvider } from "./providers/openai.js";
import type { Provider } from "./providers/types.js";

export type ProviderName = "anthropic" | "openai" | "ollama" | "lmstudio" | "offline";
export type SandboxName = "auto" | "docker" | "none";
/** single: one agent and the checks. verify: one agent plus a fresh reviewer. auto: the task decides. */
export type ModeName = "auto" | "single" | "verify";

export interface Settings {
  provider?: ProviderName;
  model?: string;
  baseUrl?: string;
  reviewProvider?: ProviderName;
  reviewModel?: string;
  reviewBaseUrl?: string;
  workers: number;
  tokens: number;
  minutes: number;
  rounds: number;
  steps: number;
  reviewers: number;
  sandbox: SandboxName;
  image: string;
  network: boolean;
  cpus: string;
  memory: string;
  commandTimeout: number;
  runsDir: string;
  /** Shell tools agents can call, run in the sandbox. */
  tools?: Record<string, CommandToolDef>;
  /** MCP servers whose listed tools agents can call. They run on the host. */
  mcpServers?: Record<string, McpServerDef>;
  /** Candidates per write subtask; the one that passes the most checks wins. */
  attempts: number;
  /** Start the MCP servers in mcpServers. Off by default: they run on the host, outside the sandbox. */
  mcp: boolean;
  /** OTLP/HTTP endpoint for traces, for example http://localhost:4318. */
  otlp?: string;
  mode: ModeName;
  /** Only loopback model servers. No remote targets, pulls, telemetry, host tools or agent network. */
  localOnly: boolean;
  /** Paths workers may never change, on top of .swarm-it.json, .swarm-it/ and files named in checks. */
  protect: string[];
  /** MCP tools allowed to make changes outside the run, as server/tool. Only from flags or environment. */
  allowEffects: string[];
}

export const DEFAULTS: Settings = {
  workers: 4,
  tokens: 1_000_000,
  minutes: 30,
  rounds: 3,
  steps: 30,
  reviewers: 2,
  sandbox: "auto",
  image: "node:22-trixie-slim",
  network: false,
  cpus: "2",
  memory: "2g",
  commandTimeout: 300,
  runsDir: ".swarm-it",
  attempts: 1,
  mcp: false,
  mode: "auto",
  localOnly: false,
  protect: [],
  allowEffects: [],
};

/**
 * Settings a project file may not set. A cloned repo can ask for MCP servers or agent network, but only
 * the person running swarm-it can turn them on, with a flag or an environment variable.
 */
export const AUTHORITY_KEYS = ["mcp", "network", "allowEffects", "otlp"] as const;

const PROVIDERS: ProviderName[] = ["anthropic", "openai", "ollama", "lmstudio", "offline"];
const LOCAL_BASE_URLS: Partial<Record<ProviderName, string>> = {
  ollama: "http://localhost:11434/v1",
  lmstudio: "http://localhost:1234/v1",
};

export const CONFIG_FILE = ".swarm-it.json";

/** Merge order: flags, then environment, then .swarm-it.json, then defaults. */
export function loadSettings(flags: Partial<Settings>, cwd = process.cwd(), env = process.env): Settings {
  const file = readConfigFile(cwd);
  const fromEnv: Partial<Settings> = stripUndefined({
    provider: env.SWARM_IT_PROVIDER as ProviderName | undefined,
    model: env.SWARM_IT_MODEL,
    baseUrl: env.SWARM_IT_BASE_URL,
    reviewProvider: env.SWARM_IT_REVIEW_PROVIDER as ProviderName | undefined,
    reviewModel: env.SWARM_IT_REVIEW_MODEL,
    reviewBaseUrl: env.SWARM_IT_REVIEW_BASE_URL,
    image: env.SWARM_IT_IMAGE,
    sandbox: env.SWARM_IT_SANDBOX as SandboxName | undefined,
    mcp: env.SWARM_IT_MCP === "1" ? true : undefined,
    otlp: env.SWARM_IT_OTLP ?? env.OTEL_EXPORTER_OTLP_ENDPOINT,
    mode: env.SWARM_IT_MODE as ModeName | undefined,
    localOnly: env.SWARM_IT_LOCAL_ONLY === "1" ? true : undefined,
    allowEffects: env.SWARM_IT_ALLOW_EFFECTS ? env.SWARM_IT_ALLOW_EFFECTS.split(",").map((x) => x.trim()).filter(Boolean) : undefined,
  });
  const settings: Settings = { ...DEFAULTS, ...file, ...fromEnv, ...stripUndefined(flags) };
  validate(settings);
  return settings;
}

export function readConfigFile(cwd: string): Partial<Settings> {
  const path = join(cwd, CONFIG_FILE);
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
  } catch (err) {
    throw new SwarmError(
      "config",
      `${CONFIG_FILE} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      `Fix or delete ${path}.`,
    );
  }
  const file = { ...(parsed as Record<string, unknown>) };
  const ignored = AUTHORITY_KEYS.filter((k) => k in file);
  for (const k of ignored) delete file[k];
  for (const k of ["runsDir", "grant"]) delete file[k];
  if (ignored.length) log.warn(`${CONFIG_FILE} sets ${ignored.join(", ")}; ignored. Only flags or environment variables can grant those.`);
  return file as Partial<Settings>;
}

function validate(s: Settings): void {
  for (const [key, value] of [["provider", s.provider], ["reviewProvider", s.reviewProvider]] as const) {
    if (value !== undefined && !PROVIDERS.includes(value)) {
      throw new SwarmError("config", `Unknown ${key} "${value}".`, `Use one of: ${PROVIDERS.join(", ")}.`);
    }
  }
  if (!["auto", "docker", "none"].includes(s.sandbox)) {
    throw new SwarmError("config", `Unknown sandbox "${s.sandbox}".`, "Use auto, docker or none.");
  }
  const positive: [string, number][] = [
    ["workers", s.workers],
    ["tokens", s.tokens],
    ["minutes", s.minutes],
    ["rounds", s.rounds],
    ["steps", s.steps],
    ["command-timeout", s.commandTimeout],
    ["attempts", s.attempts],
  ];
  for (const [name, value] of positive) {
    if (!Number.isInteger(value) || value < 1) {
      throw new SwarmError("usage", `--${name} must be a whole number above 0.`, `Pass --${name} 1 or more.`);
    }
  }
  if (!["auto", "single", "verify"].includes(s.mode)) {
    throw new SwarmError("usage", `Unknown mode "${s.mode}".`, "Use single, verify or auto.");
  }
  if (!Array.isArray(s.protect) || !Array.isArray(s.allowEffects)) {
    throw new SwarmError("config", "protect and allowEffects must be lists of strings.", 'Example: "protect": ["test/**"]');
  }
  for (const e of s.allowEffects) {
    if (!/^[a-z][a-z0-9_-]*\/(\*|[A-Za-z0-9_.-]+)$/.test(e)) throw new SwarmError("usage", `--allow-effect "${e}" is not server/tool.`, "Pass --allow-effect github/create_issue.");
  }
  if (!Number.isInteger(s.reviewers) || s.reviewers < 0 || s.reviewers > 3) {
    throw new SwarmError("usage", "--reviewers must be 0, 1, 2 or 3.", "Pass --reviewers 2 for blind review with a tiebreak.");
  }
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== "")) as Partial<T>;
}

export interface ProviderChoice {
  provider: Provider;
  /** How the provider was picked, for the report. */
  source: string;
}

export async function resolveProvider(
  s: { provider?: ProviderName; model?: string; baseUrl?: string; localOnly?: boolean },
  env = process.env,
): Promise<ProviderChoice> {
  const name = s.provider ?? (await detectProvider(env, s.localOnly));
  const noRedirects = Boolean(s.localOnly);
  switch (name) {
    case "offline":
      return { provider: new OfflineProvider(), source: s.provider ? "set" : "detected" };
    case "anthropic":
      return {
        provider: new AnthropicProvider({ model: s.model ?? DEFAULT_ANTHROPIC_MODEL, baseUrl: s.baseUrl }),
        source: s.provider ? "set" : "detected Anthropic credentials",
      };
    case "openai": {
      const baseUrl = s.baseUrl ?? env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
      const apiKey = env.SWARM_IT_API_KEY ?? env.OPENAI_API_KEY;
      if (!s.model) {
        throw new SwarmError(
          "config",
          "The openai provider needs a model name.",
          "Pass --model, for example --model gpt-5, or set SWARM_IT_MODEL.",
        );
      }
      return {
        provider: new OpenAICompatibleProvider({ model: s.model, baseUrl, apiKey, noRedirects }),
        source: s.provider ? "set" : "detected OPENAI_API_KEY",
      };
    }
    case "ollama":
    case "lmstudio": {
      const baseUrl = s.baseUrl ?? (LOCAL_BASE_URLS[name] as string);
      const apiKey = env.SWARM_IT_API_KEY;
      let model = s.model;
      if (!model) {
        const models = await listModels(baseUrl, apiKey, undefined, noRedirects);
        if (models.length === 0) {
          throw new SwarmError(
            "config",
            `${name} is running but has no models.`,
            name === "ollama" ? "Run `ollama pull qwen3` (or any model), then retry." : "Load a model in LM Studio, then retry.",
          );
        }
        model = models[0];
      }
      return {
        provider: new OpenAICompatibleProvider({ model, baseUrl, apiKey, noRedirects }),
        source: s.provider ? "set" : `detected ${name} at ${baseUrl}`,
      };
    }
  }
}

/** Provider picked from the environment alone, with no network. Undefined means a local server probe is needed. */
export function passiveProvider(env: NodeJS.ProcessEnv, localOnly = false): ProviderName | undefined {
  if (localOnly) return undefined;
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_PROFILE) return "anthropic";
  if (env.HOME && existsSync(join(env.HOME, ".config", "anthropic"))) return "anthropic";
  if (env.OPENAI_API_KEY) return "openai";
  return undefined;
}

export const LOCAL_SERVERS = LOCAL_BASE_URLS;

async function detectProvider(env: NodeJS.ProcessEnv, localOnly = false): Promise<ProviderName> {
  const passive = passiveProvider(env, localOnly);
  if (passive) return passive;
  if (localOnly) return probeLocal();
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_PROFILE) return "anthropic";
  // Profile written by `ant auth login`; the provider gets a token from the ant CLI.
  if (env.HOME && existsSync(join(env.HOME, ".config", "anthropic"))) return "anthropic";
  if (env.OPENAI_API_KEY) return "openai";
  return probeLocal();
}

async function probeLocal(): Promise<ProviderName> {
  for (const name of ["ollama", "lmstudio"] as const) {
    try {
      await listModels(LOCAL_BASE_URLS[name] as string, undefined, 1000);
      return name;
    } catch {
      // not running
    }
  }
  throw new SwarmError(
    "config",
    "No model provider found.",
    "Do one of: set ANTHROPIC_API_KEY; set OPENAI_API_KEY and --model; start Ollama (`ollama serve`); or pass --provider offline to try the pipeline with no model.",
  );
}
