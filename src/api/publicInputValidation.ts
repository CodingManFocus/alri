import { AlriError } from "../domain/errors.js";
import { isRuntimeName, type RuntimeName } from "../domain/runtime.js";
import type { AlriAbortSignal } from "./platformTypes.js";

export function requirePublicRecord(
  value: unknown,
  name: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidPublicInput(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function assertPublicKeys(
  record: Readonly<Record<string, unknown>>,
  allowedKeys: ReadonlySet<string>,
  name: string,
): void {
  for (const key in record) {
    if (!Object.hasOwn(record, key)) {
      throw invalidPublicInput(
        `${name} contains inherited property ${key}`,
      );
    }
  }
  for (const key of allowedKeys) {
    if (key in record && !Object.hasOwn(record, key)) {
      throw invalidPublicInput(
        `${name} contains inherited property ${key}`,
      );
    }
  }
  const unsupportedKey = Object.keys(record).find(
    (key) => !allowedKeys.has(key),
  );
  if (unsupportedKey !== undefined) {
    throw invalidPublicInput(
      `${name} contains unsupported property ${unsupportedKey}`,
    );
  }
}

export function requirePublicRuntimeName(
  value: unknown,
  name = "runtime",
): RuntimeName {
  if (typeof value !== "string" || !isRuntimeName(value)) {
    throw new AlriError(`Unsupported ${name}: ${String(value)}`, {
      code: "unsupportedRuntime",
      hint: "Choose llama.cpp, sglang, or vllm.",
    });
  }
  return value;
}

export function requirePublicText(
  value: unknown,
  name: string,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value)
  ) {
    throw invalidPublicInput(
      `${name} must be a non-empty normalized string without control characters`,
    );
  }
  return value;
}

export function validateOptionalPublicBoolean(
  value: unknown,
  name: string,
): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw invalidPublicInput(`${name} must be a boolean`);
  }
}

export function validateOptionalPublicFunction(
  value: unknown,
  name: string,
): void {
  if (value !== undefined && typeof value !== "function") {
    throw invalidPublicInput(`${name} must be a function`);
  }
}

export function validateOptionalPublicSignal(
  value: unknown,
  name = "signal",
): void {
  if (value === undefined) {
    return;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as Partial<AlriAbortSignal>).aborted !== "boolean" ||
    typeof (value as Partial<AlriAbortSignal>).addEventListener !== "function" ||
    typeof (value as Partial<AlriAbortSignal>).removeEventListener !== "function" ||
    typeof (value as Partial<AlriAbortSignal>).throwIfAborted !== "function"
  ) {
    throw invalidPublicInput(`${name} must be an AbortSignal`);
  }
}

export function invalidPublicInput(reason: string): AlriError {
  return new AlriError(`Invalid public API input: ${reason}.`, {
    code: "invalidArguments",
  });
}
