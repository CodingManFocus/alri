import { spawn } from "node:child_process";

import { AlriError } from "../../domain/errors.js";
import type { CommandSpec } from "../../domain/process.js";
import {
  ProcessTreeTerminator,
  type ProcessTreeChild,
} from "./processTreeTerminator.js";

export interface ForegroundProcessExit {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly forwardedSignal?: (typeof forwardedSignals)[number];
}

export interface ForegroundProcessHandle {
  readonly exit: Promise<ForegroundProcessExit>;
  terminate(signal?: NodeJS.Signals): boolean;
}

export interface ForegroundChildProcess extends ProcessTreeChild {
  once(event: "error", listener: (error: Error) => void): this;
  once(
    event: "exit",
    listener: (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
    ) => void,
  ): this;
}

export interface ForegroundSpawnOptions {
  readonly cwd?: string;
  readonly detached: true;
  readonly env: NodeJS.ProcessEnv;
  readonly shell: false;
  readonly stdio: "inherit";
  readonly windowsHide: true;
}

export type ForegroundSpawn = (
  executablePath: string,
  arguments_: readonly string[],
  options: ForegroundSpawnOptions,
) => ForegroundChildProcess;

export interface ProcessSignalSource {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  removeListener(signal: NodeJS.Signals, listener: () => void): unknown;
}

export interface ForegroundProcessDependencies {
  readonly spawnProcess?: ForegroundSpawn;
  readonly signalSource?: ProcessSignalSource;
  readonly environment?: NodeJS.ProcessEnv;
  readonly processTreeTerminator?: Pick<
    ProcessTreeTerminator,
    "terminate" | "isRunning"
  >;
  readonly terminationGraceMilliseconds?: number;
}

const forwardedSignals = ["SIGINT", "SIGTERM"] as const;

export class ForegroundProcess {
  private readonly spawnProcess: ForegroundSpawn;
  private readonly signalSource: ProcessSignalSource;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly processTreeTerminator: Pick<
    ProcessTreeTerminator,
    "terminate" | "isRunning"
  >;
  private readonly terminationGraceMilliseconds: number;

  public constructor(dependencies: ForegroundProcessDependencies = {}) {
    this.spawnProcess = dependencies.spawnProcess ?? defaultSpawn;
    this.signalSource = dependencies.signalSource ?? process;
    this.environment = dependencies.environment ?? process.env;
    this.processTreeTerminator =
      dependencies.processTreeTerminator ?? new ProcessTreeTerminator();
    this.terminationGraceMilliseconds =
      dependencies.terminationGraceMilliseconds ?? 5_000;
    validateTerminationGrace(this.terminationGraceMilliseconds);
  }

  public start(command: CommandSpec): ForegroundProcessHandle {
    let child: ForegroundChildProcess;
    try {
      child = this.spawnProcess(
        command.executablePath,
        [...command.arguments],
        {
          ...(command.workingDirectory === undefined
            ? {}
            : { cwd: command.workingDirectory }),
          detached: true,
          env:
            command.environment === undefined
              ? this.environment
              : { ...this.environment, ...command.environment },
          shell: false,
          stdio: "inherit",
          windowsHide: true,
        },
      );
    } catch (error) {
      throw startError(command.executablePath, error);
    }

    let completed = false;
    let terminationRequested = false;
    let forceKillRequested = false;
    let forwardedSignal: (typeof forwardedSignals)[number] | undefined;
    let forceKillTimeout: ReturnType<typeof setTimeout> | undefined;
    let resolveExit: (result: ForegroundProcessExit) => void = () => undefined;
    let rejectExit: (error: unknown) => void = () => undefined;
    const exit = new Promise<ForegroundProcessExit>((resolvePromise, rejectPromise) => {
      resolveExit = resolvePromise;
      rejectExit = rejectPromise;
    });

    const signalListeners = new Map<NodeJS.Signals, () => void>();
    const removeSignalListeners = (): void => {
      for (const [signal, listener] of signalListeners) {
        this.signalSource.removeListener(signal, listener);
      }
      signalListeners.clear();
    };
    const requestForceKill = (): boolean => {
      if (forceKillRequested) {
        return false;
      }
      forceKillRequested = true;
      if (forceKillTimeout !== undefined) {
        clearTimeout(forceKillTimeout);
        forceKillTimeout = undefined;
      }
      return this.processTreeTerminator.terminate(child, "SIGKILL");
    };
    const scheduleForceKill = (): void => {
      forceKillTimeout = setTimeout(() => {
        forceKillTimeout = undefined;
        if (this.processTreeTerminator.isRunning(child)) {
          requestForceKill();
        }
      }, this.terminationGraceMilliseconds);
    };
    const terminate = (signal: NodeJS.Signals = "SIGTERM"): boolean => {
      if (completed) {
        return false;
      }
      if (terminationRequested) {
        if (signal !== "SIGKILL" || forceKillRequested) {
          return false;
        }
        return requestForceKill();
      } else {
        terminationRequested = true;
      }
      if (signal === "SIGKILL") {
        return requestForceKill();
      }
      const terminated = this.processTreeTerminator.terminate(child, signal);
      scheduleForceKill();
      return terminated;
    };

    child.once("error", (error) => {
      if (completed) {
        return;
      }
      completed = true;
      removeSignalListeners();
      if (
        forceKillTimeout !== undefined &&
        !this.processTreeTerminator.isRunning(child)
      ) {
        clearTimeout(forceKillTimeout);
        forceKillTimeout = undefined;
      }
      rejectExit(startError(command.executablePath, error));
    });
    child.once("exit", (exitCode, signal) => {
      if (completed) {
        return;
      }
      completed = true;
      removeSignalListeners();
      if (
        forceKillTimeout !== undefined &&
        !this.processTreeTerminator.isRunning(child)
      ) {
        clearTimeout(forceKillTimeout);
        forceKillTimeout = undefined;
      }
      resolveExit({
        exitCode,
        signal,
        ...(forwardedSignal === undefined ? {} : { forwardedSignal }),
      });
    });

    for (const signal of forwardedSignals) {
      const listener = (): void => {
        forwardedSignal ??= signal;
        if (!terminationRequested) {
          terminate(signal);
          return;
        }
        terminate("SIGKILL");
      };
      signalListeners.set(signal, listener);
      this.signalSource.on(signal, listener);
    }

    return { exit, terminate };
  }
}

function validateTerminationGrace(terminationGraceMilliseconds: number): void {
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

function defaultSpawn(
  executablePath: string,
  arguments_: readonly string[],
  options: ForegroundSpawnOptions,
): ForegroundChildProcess {
  return spawn(executablePath, [...arguments_], options);
}

function startError(executablePath: string, error: unknown): AlriError {
  const detail = error instanceof Error ? error.message : String(error);
  return new AlriError(`Unable to start ${executablePath}: ${detail}`, {
    code: "serverStartFailed",
    cause: error,
  });
}
