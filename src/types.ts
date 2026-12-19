export interface Check {
  id: string;
  description: string;
  /** Shell command run inside the sandbox. Exit code 0 means the check passed. */
  command?: string;
}

export interface Budget {
  tokens: number;
  minutes: number;
  maxWorkers: number;
  maxRounds: number;
}

export interface Objective {
  goal: string;
  endState: string;
  checks: Check[];
  assumptions: string[];
  outOfScope: string[];
  budget: Budget;
}

export type SubtaskMode = "read" | "write";

export interface Subtask {
  id: string;
  title: string;
  instructions: string;
  mode: SubtaskMode;
  /** Paths or directories this subtask may change. Empty means the whole workspace. */
  scope: string[];
  dependsOn: string[];
  /** Project role name from .swarm-it/roles. */
  role?: string;
}

export type WidthBasis = "measured" | "rule";

export interface Plan {
  mode: "single" | "swarm";
  reason: string;
  width: number;
  widthBasis: WidthBasis;
  waves: Subtask[][];
  /** Single mode: the planner's subtasks, given to the one worker as a checklist. */
  checklist: Subtask[];
}

export type WorkerStatus = "done" | "step_limit" | "failed";

export interface WorkerResult {
  subtaskId: string;
  status: WorkerStatus;
  summary: string;
  claims: string[];
  patch: string;
  filesChanged: string[];
  steps: number;
  error?: string;
}

export type Severity = "blocker" | "major" | "minor";

/** One review fault format, shared by reviewers, the adjudicator and the report. */
export interface Fault {
  severity: Severity;
  check?: string;
  file?: string;
  line?: number;
  claim: string;
  evidence: string;
  fix: string;
}

export interface Review {
  reviewer: string;
  verdict: "pass" | "fail";
  faults: Fault[];
}

export interface CheckResult {
  id: string;
  command?: string;
  status: "pass" | "fail" | "skipped";
  exitCode?: number;
  output: string;
  reason?: string;
}

export type EvidenceBasis = "measured" | "estimated" | "guessed";

export interface LedgerEntry {
  claim: string;
  basis: EvidenceBasis;
  source: string;
}

export type RunStatus = "met" | "not_met" | "budget_exhausted" | "aborted" | "planned" | "failed";
