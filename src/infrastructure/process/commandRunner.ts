import { spawn } from "node:child_process";

import { AlriError } from "../../domain/errors.js";
import type { CommandResult, CommandSpec } from "../../domain/process.js";

export interface CommandRunOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMilliseconds?: number;
  readonly maxOutputBytes?: number;
}

export class CommandRunner {
  public async run(
    command: CommandSpec,
    options: CommandRunOptions = {},
  ): Promise<CommandResult> {
    const timeoutMilliseconds = options.timeoutMilliseconds ?? 30_000;
    const maxOutputBytes = options.maxOutputBytes ?? 1024 * 1024;

    return new Promise<CommandResult>((resolve, reject) => {
      let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let finished = false;
      let timedOut = false;

      const child = spawn(command.executablePath, [...command.arguments], {
        cwd: command.workingDirectory,
        env: command.environment
          ? { ...process.env, ...command.environment }
          : process.env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const timeout = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, timeoutMilliseconds);
      timeout.unref();

      const abort = (): void => {
        child.kill("SIGTERM");
      };
      options.signal?.addEventListener("abort", abort, { once: true });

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
        options.signal?.removeEventListener("abort", abort);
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
        options.signal?.removeEventListener("abort", abort);

        if (options.signal?.aborted) {
          reject(options.signal.reason ?? new Error("Command was cancelled."));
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
