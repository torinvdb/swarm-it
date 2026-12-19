export interface Check {
  id: string;
  description: string;
  /** Shell command run inside the sandbox. Exit code 0 means the check passed. */
  command?: string;
  /**
   * A required check must run and pass before a run counts as verified. Defaults to true for
   * checks with a command. Checks without a command are judged by review and never verify a run.
   */
  required?: boolean;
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
  /** Fix rounds: ids of earlier subtasks whose unmet obligations this subtask replaces. */
  resolves?: string[];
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

export type WorkerStatus = "done" | "step_limit" | "failed" | "cancelled";

export interface WorkerResult {
  subtaskId: string;
  status: WorkerStatus;
  summary: string;
  claims: string[];
  patch: string;
  filesChanged: string[];
  steps: number;
  error?: string;
  /** Paths the worker changed that were dropped before integration: out of scope or protected. */
  excluded?: string[];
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

/**
 * Operational outcome of a run. "met" is reserved for complete evidence: every required check ran and
 * passed, review did not veto, and every contribution was accounted for. "reviewed" means the only
 * evidence is a passing review. "simulated" is the demo.
 */
export type RunStatus =
  | "met"
  | "reviewed"
  | "not_met"
  | "partial"
  | "blocked"
  | "budget_exhausted"
  | "cancelled"
  | "aborted"
  | "planned"
  | "failed"
  | "simulated";

/** How much of the result is backed by evidence, separate from how the run ended. */
export type VerificationLevel = "verified" | "reviewed" | "unverified" | "failed" | "simulated" | "legacy";

export interface Verification {
  level: VerificationLevel;
  /** Why the level is not "verified", one line each. Empty when verified. */
  reasons: string[];
  /** Required command checks that passed, out of all required command checks. */
  requiredPassed: number;
  requiredTotal: number;
}

/** Something a subtask owed the run: its change (write) or its findings (read). */
export interface Obligation {
  subtask: string;
  title: string;
  mode: SubtaskMode;
  state: "open" | "delivered" | "cleared";
  /** Why it is open, or which worker delivered or cleared it. */
  detail: string;
  /** Round the obligation was created in. */
  round: number;
}
