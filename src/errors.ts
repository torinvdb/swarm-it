export type ErrorCode =
  | "usage"
  | "config"
  | "provider"
  | "provider_output"
  | "sandbox"
  | "workspace"
  | "budget"
  | "aborted"
  | "not_found"
  | "evidence"
  | "internal";

/** An error that always carries a concrete fix for the person running the tool. */
export class SwarmError extends Error {
  readonly code: ErrorCode;
  readonly fix: string;

  constructor(code: ErrorCode, message: string, fix: string) {
    super(message);
    this.name = "SwarmError";
    this.code = code;
    this.fix = fix;
  }

  toJSON(): { error: { code: ErrorCode; message: string; fix: string } } {
    return { error: { code: this.code, message: this.message, fix: this.fix } };
  }
}

export function asSwarmError(err: unknown): SwarmError {
  if (err instanceof SwarmError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new SwarmError(
    "internal",
    message,
    "Run `swarm-it doctor`. If it passes, open an issue with the output of `swarm-it inspect <run> --json`.",
  );
}

export function exitCodeFor(code: ErrorCode): number {
  switch (code) {
    case "usage":
    case "config":
      return 2;
    case "aborted":
      return 130;
    default:
      return 1;
  }
}
