import { spawnSync } from "node:child_process";

export interface ProcessTreeChild {
  readonly pid?: number | undefined;
  kill(signal?: NodeJS.Signals): boolean;
}

export type ProcessKill = (
  processId: number,
  signal?: NodeJS.Signals | number,
) => boolean;

export type TaskTreeKill = (arguments_: readonly string[]) => boolean;

export interface ProcessTreeTerminatorDependencies {
  readonly platform?: NodeJS.Platform;
  readonly killProcess?: ProcessKill;
  readonly killTaskTree?: TaskTreeKill;
}

export class ProcessTreeTerminator {
  private readonly platform: NodeJS.Platform;
  private readonly killProcess: ProcessKill;
  private readonly killTaskTree: TaskTreeKill;

  public constructor(dependencies: ProcessTreeTerminatorDependencies = {}) {
    this.platform = dependencies.platform ?? process.platform;
    this.killProcess = dependencies.killProcess ?? defaultProcessKill;
    this.killTaskTree = dependencies.killTaskTree ?? defaultTaskTreeKill;
  }

  public terminate(
    child: ProcessTreeChild,
    signal: NodeJS.Signals = "SIGTERM",
  ): boolean {
    const processId = child.pid;
    if (!isValidProcessId(processId)) {
      return killDirectChild(child, signal);
    }

    if (this.platform === "win32") {
      const arguments_ = ["/PID", String(processId), "/T"];
      if (signal === "SIGKILL") {
        arguments_.push("/F");
      }
      try {
        if (this.killTaskTree(arguments_)) {
          return true;
        }
      } catch {
        // Fall back to the direct child when taskkill cannot be started.
      }
      return killDirectChild(child, signal);
    }

    try {
      this.killProcess(-processId, signal);
      return true;
    } catch {
      return killDirectChild(child, signal);
    }
  }

  public isRunning(child: ProcessTreeChild): boolean {
    const processId = child.pid;
    if (!isValidProcessId(processId)) {
      return false;
    }

    const targetProcessId = this.platform === "win32" ? processId : -processId;
    try {
      this.killProcess(targetProcessId, 0);
      return true;
    } catch (error) {
      return isPermissionError(error);
    }
  }
}

export function createsProcessGroup(platform: NodeJS.Platform): boolean {
  return platform !== "win32";
}

function defaultProcessKill(
  processId: number,
  signal?: NodeJS.Signals | number,
): boolean {
  return process.kill(processId, signal);
}

function defaultTaskTreeKill(arguments_: readonly string[]): boolean {
  const result = spawnSync("taskkill.exe", [...arguments_], {
    shell: false,
    stdio: "ignore",
    windowsHide: true,
  });
  return result.error === undefined && result.status === 0;
}

function killDirectChild(
  child: ProcessTreeChild,
  signal: NodeJS.Signals,
): boolean {
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}

function isValidProcessId(processId: number | undefined): processId is number {
  return (
    processId !== undefined &&
    Number.isSafeInteger(processId) &&
    processId > 0
  );
}

function isPermissionError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "EPERM"
  );
}
