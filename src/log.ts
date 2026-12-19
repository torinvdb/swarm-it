/** Progress output goes to stderr so stdout stays clean for --json and pipes. */
let quiet = false;

export function setQuiet(value: boolean): void {
  quiet = value;
}

export function info(message: string): void {
  if (!quiet) process.stderr.write(`${message}\n`);
}

export function step(label: string, message: string): void {
  if (!quiet) process.stderr.write(`[${label}] ${message}\n`);
}

export function warn(message: string): void {
  process.stderr.write(`warning: ${message}\n`);
}
