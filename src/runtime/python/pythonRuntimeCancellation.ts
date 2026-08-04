import { AlriError } from "../../domain/errors.js";

export function throwIfPythonRuntimeCancelled(
  signal: AbortSignal | undefined,
): void {
  if (signal?.aborted !== true) {
    return;
  }
  if (signal.reason instanceof AlriError && signal.reason.code === "cancelled") {
    throw signal.reason;
  }
  throw new AlriError("Python runtime operation was cancelled.", {
    code: "cancelled",
    cause: signal.reason,
  });
}

export function rethrowIfPythonRuntimeCancelled(
  error: unknown,
  signal: AbortSignal | undefined,
): void {
  if (error instanceof AlriError && error.code === "cancelled") {
    throw error;
  }
  throwIfPythonRuntimeCancelled(signal);
}
