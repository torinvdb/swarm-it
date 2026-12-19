import { SwarmError } from "./errors.js";

/**
 * Extract the first complete JSON object from model output.
 * Models wrap JSON in prose or code fences; this finds the first balanced object.
 */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = fenced ? [fenced[1], text] : [text];
  for (const candidate of candidates) {
    const obj = firstBalancedObject(candidate);
    if (obj === undefined) continue;
    try {
      return JSON.parse(obj);
    } catch {
      continue;
    }
  }
  throw new SwarmError(
    "provider_output",
    `Model reply did not contain a JSON object: ${preview(text)}`,
    "Use a model that follows JSON instructions (for local models, try a larger one), or lower the temperature in your provider settings.",
  );
}

function firstBalancedObject(text: string): string | undefined {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

export function preview(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

// Small runtime validators. Model output is untrusted input.

export function obj(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw bad(where, "an object");
  }
  return value as Record<string, unknown>;
}

export function str(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") throw bad(where, "a non-empty string");
  return value;
}

export function optStr(value: unknown, where: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw bad(where, "a string");
  return value;
}

export function arr(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) throw bad(where, "an array");
  return value;
}

export function optNum(value: unknown, where: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw bad(where, "a number");
  return value;
}

function bad(where: string, expected: string): SwarmError {
  return new SwarmError(
    "provider_output",
    `Model output field \`${where}\` is not ${expected}.`,
    "Retry the run. If it keeps failing, use a stronger model with --model.",
  );
}
