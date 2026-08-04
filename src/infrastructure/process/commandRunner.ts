import { spawn } from "node:child_process";

import { AlriError } from "../../domain/errors.js";
import type { CommandResult, CommandSpec } from "../../domain/process.js";
import {
  createsProcessGroup,
  ProcessTreeTerminator,
} from "./processTreeTerminator.js";

export interface CommandRunOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMilliseconds?: number;
  readonly maxOutputBytes?: number;
  readonly terminationGraceMilliseconds?: number;
}

export interface CommandRunnerDependencies {
  readonly environment?: NodeJS.ProcessEnv;
}

export class CommandRunner {
  private readonly processTreeTerminator = new ProcessTreeTerminator();
  private readonly environment: NodeJS.ProcessEnv;

  public constructor(dependencies: CommandRunnerDependencies = {}) {
    this.environment = dependencies.environment ?? process.env;
  }

  public async run(
    command: CommandSpec,
    options: CommandRunOptions = {},
  ): Promise<CommandResult> {
    const timeoutMilliseconds = options.timeoutMilliseconds ?? 30_000;
    const maxOutputBytes = options.maxOutputBytes ?? 1024 * 1024;
    const terminationGraceMilliseconds =
      options.terminationGraceMilliseconds ?? 5_000;
    validateOptions(
      timeoutMilliseconds,
      maxOutputBytes,
      terminationGraceMilliseconds,
    );
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("Command was cancelled.");
    }

    return new Promise<CommandResult>((resolve, reject) => {
      let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let finished = false;
      let timedOut = false;
      let cancellationRequested = false;
      let cancellationReason: unknown;
      let terminationRequested = false;
      let forceKillTimeout: ReturnType<typeof setTimeout> | undefined;

      const child = spawn(command.executablePath, [...command.arguments], {
        cwd: command.workingDirectory,
        env: command.environment
          ? { ...this.environment, ...command.environment }
          : this.environment,
        detached: createsProcessGroup(process.platform),
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const requestTermination = (): void => {
        if (finished || terminationRequested) {
          return;
        }
        terminationRequested = true;
        this.processTreeTerminator.terminate(child, "SIGTERM");
        forceKillTimeout = setTimeout(() => {
          forceKillTimeout = undefined;
          if (this.processTreeTerminator.isRunning(child)) {
            this.processTreeTerminator.terminate(child, "SIGKILL");
          }
        }, terminationGraceMilliseconds);
      };
      const timeout = setTimeout(() => {
        timedOut = true;
        requestTermination();
      }, timeoutMilliseconds);
      timeout.unref();

      const abort = (): void => {
        cancellationRequested = true;
        cancellationReason =
          options.signal?.reason ?? new Error("Command was cancelled.");
        requestTermination();
      };
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) {
        abort();
      }

      child.stdout.on("data", (chunk: Buffer) => {
        stdout = appendBounded(stdout, chunk, maxOutputBytes);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = appendBounded(stderr, chunk, maxOutputBytes);
      });

      child.once("error", (error) => {
        if (finished) {
          return;
        }
        finished = true;
        clearTimeout(timeout);
        if (
          forceKillTimeout !== undefined &&
          (!terminationRequested ||
            !this.processTreeTerminator.isRunning(child))
        ) {
          clearTimeout(forceKillTimeout);
        }
        options.signal?.removeEventListener("abort", abort);
        if (cancellationRequested) {
          reject(cancellationReason);
          return;
        }
        reject(
          new AlriError(`Unable to start ${command.executablePath}: ${error.message}`, {
            code: "runtimeInstallFailed",
            cause: error,
          }),
        );
      });

      child.once("close", (exitCode, signal) => {
        if (finished) {
          return;
        }
        finished = true;
        clearTimeout(timeout);
        if (
          forceKillTimeout !== undefined &&
          (!terminationRequested ||
            !this.processTreeTerminator.isRunning(child))
        ) {
          clearTimeout(forceKillTimeout);
        }
        options.signal?.removeEventListener("abort", abort);

        if (cancellationRequested) {
          reject(cancellationReason);
          return;
        }

        if (timedOut) {
          reject(
            new AlriError(
              `Command timed out after ${timeoutMilliseconds}ms: ${command.executablePath}`,
              { code: "runtimeInstallFailed" },
            ),
          );
          return;
        }

        resolve({
          exitCode,
          signal,
          stdout: stdout.toString("utf8"),
          stderr: stderr.toString("utf8"),
        });
      });
    });
  }
}

function validateOptions(
  timeoutMilliseconds: number,
  maxOutputBytes: number,
  terminationGraceMilliseconds: number,
): void {
  if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds < 0) {
    throw new AlriError("timeoutMilliseconds must be a non-negative integer.", {
      code: "invalidArguments",
    });
  }
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw new AlriError("maxOutputBytes must be a non-negative integer.", {
      code: "invalidArguments",
    });
  }
  if (
    !Number.isSafeInteger(terminationGraceMilliseconds) ||
    terminationGraceMilliseconds < 0
  ) {
    throw new AlriError(
      "terminationGraceMilliseconds must be a non-negative integer.",
      { code: "invalidArguments" },
    );
  }
}

function appendBounded(
  current: Buffer<ArrayBufferLike>,
  chunk: Buffer<ArrayBufferLike>,
  maxOutputBytes: number,
): Buffer<ArrayBufferLike> {
  if (current.length >= maxOutputBytes) {
    return current;
  }

  return Buffer.concat([
    current,
    chunk.subarray(0, Math.max(0, maxOutputBytes - current.length)),
  ]);
}
