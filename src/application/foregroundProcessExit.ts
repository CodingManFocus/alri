import { AlriError, type AlriErrorCode } from "../domain/errors.js";
import type { ForegroundProcessExit } from "../infrastructure/process/foregroundProcess.js";

export interface SuccessfulForegroundProcessOptions {
  readonly description: string;
  readonly failureCode: AlriErrorCode;
}

export function assertSuccessfulForegroundProcess(
  exit: ForegroundProcessExit,
  options: SuccessfulForegroundProcessOptions,
): void {
  if (exit.forwardedSignal !== undefined) {
    throw new AlriError(
      `${options.description} was cancelled by ${exit.forwardedSignal}.`,
      {
        code: "cancelled",
        exitCode: signalExitCode(exit.forwardedSignal),
      },
    );
  }
  if (exit.exitCode !== null && exit.exitCode !== 0) {
    throw new AlriError(
      `${options.description} exited with code ${exit.exitCode}.`,
      {
        code: options.failureCode,
        exitCode: normalizeExitCode(exit.exitCode),
      },
    );
  }
  if (exit.signal !== null) {
    throw new AlriError(
      `${options.description} was terminated by ${exit.signal}.`,
      {
        code: options.failureCode,
        exitCode: signalExitCode(exit.signal),
      },
    );
  }
  if (exit.exitCode === null) {
    throw new AlriError(
      `${options.description} ended without an exit status.`,
      { code: options.failureCode },
    );
  }
}

function normalizeExitCode(value: number): number {
  return value >= 1 && value <= 255 ? value : 1;
}

function signalExitCode(signal: NodeJS.Signals): number {
  if (signal === "SIGINT") {
    return 130;
  }
  if (signal === "SIGTERM") {
    return 143;
  }
  return 1;
}
