// Library entry point. The CLI and the MCP server are built on these same functions.

export { runSwarm, preflight, buildLedger, type RunRequest, type RunReport, type RoundReport } from "./run.js";
export { loadSettings, resolveProvider, DEFAULTS, type Settings } from "./config.js";
export { loadExtensions, parseRole, commandTools, mcpTools, type AgentTool, type CommandToolDef, type Extensions, type McpServerDef, type RoleDef } from "./extensions.js";
export { decide, layer, parseSubtasks } from "./planner.js";
export { onEvent, openRun, openRunExact, listRuns, RunLog } from "./runlog.js";
export { applyRun, type ApplyOptions, type ApplyResult } from "./apply.js";
export { buildHandoff, type Handoff } from "./handoff.js";
export { startDetached, runStatus, waitFor, cancelRun, type RunStatusInfo } from "./background.js";
export { McpServer, serveStdio, TOOLS as MCP_TOOLS } from "./mcp.js";
export { McpClient } from "./mcp-client.js";
export { DockerSandbox, NoSandbox, resolveSandbox, type Sandbox, type ExecResult } from "./sandbox.js";
export { TraceRecorder, traceToOtlp } from "./otel.js";
export { render, type Format } from "./report.js";
export { routeInventory, grantHash, renderRoutes, type Route } from "./policy.js";
export { readManifest, type Manifest } from "./manifest.js";
export { readApproval, type Approval } from "./approval.js";
export { readCheckpoint, type Checkpoint } from "./checkpoint.js";
export { EffectLedger, effectKey } from "./effects.js";
export { judge } from "./verdict.js";
export { runDemo } from "./demo.js";
export { SwarmError } from "./errors.js";
export { VERSION } from "./version.js";
export type { ChatMessage, Completion, CompletionRequest, Provider, Usage } from "./providers/types.js";
export type * from "./types.js";
