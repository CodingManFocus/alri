import { randomUUID } from "node:crypto";
import { open, readFile, rm } from "node:fs/promises";

import { AlriError } from "../domain/errors.js";

interface LockContents {
  readonly token: string;
  readonly processId: number;
  readonly createdAt: string;
}

export interface FileLockOptions {
  readonly staleAfterMilliseconds?: number;
  readonly now?: () => Date;
  readonly isProcessAlive?: (processId: number) => boolean;
}

export class FileLock {
  private released = false;

  private constructor(
    private readonly lockPath: string,
    private readonly token: string,
  ) {}

  public static async acquire(
    lockPath: string,
    options: FileLockOptions = {},
  ): Promise<FileLock> {
    const now = options.now ?? (() => new Date());
    const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
    const staleAfterMilliseconds =
      options.staleAfterMilliseconds ?? 30 * 60 * 1_000;
    if (
      !Number.isSafeInteger(staleAfterMilliseconds) ||
      staleAfterMilliseconds < 0
    ) {
      throw new AlriError(
        "staleAfterMilliseconds must be a non-negative integer.",
        { code: "invalidArguments" },
      );
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = randomUUID();
      const lockContents: LockContents = {
        token,
        processId: process.pid,
        createdAt: now().toISOString(),
      };

      try {
        const file = await open(lockPath, "wx", 0o600);
        try {
          await file.writeFile(`${JSON.stringify(lockContents)}\n`, "utf8");
        } finally {
          await file.close();
        }
        return new FileLock(lockPath, token);
      } catch (error) {
        if (!isNodeError(error) || error.code !== "EEXIST") {
          throw error;
        }

        const current = await readLockContents(lockPath);
        const age = now().getTime() - Date.parse(current.createdAt);
        if (isProcessAlive(current.processId)) {
          throw heldLockError(lockPath, current.processId);
        }
        if (attempt !== 0 || age < -staleAfterMilliseconds) {
          throw invalidRecoveryState(lockPath);
        }

        await recoverDeadLock(lockPath, current.token, isProcessAlive);
        continue;
      }
    }

    throw new AlriError(`Unable to acquire ${lockPath}.`, {
      code: "runtimeInstallFailed",
    });
  }

  public async release(): Promise<void> {
    if (this.released) {
      return;
    }

    this.released = true;
    try {
      const current = await readLockContents(this.lockPath);
      if (current.token === this.token) {
        await rm(this.lockPath, { force: true });
      }
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") {
        throw error;
      }
    }
  }
}

async function recoverDeadLock(
  lockPath: string,
  expectedToken: string,
  isProcessAlive: (processId: number) => boolean,
): Promise<void> {
  const recoveryPath = `${lockPath}.recovery`;
  let recoveryFile;
  try {
    recoveryFile = await open(recoveryPath, "wx", 0o600);
    await recoveryFile.writeFile(
      `${JSON.stringify({ processId: process.pid, createdAt: new Date().toISOString() })}\n`,
      "utf8",
    );
  } catch (error) {
    await recoveryFile?.close().catch(() => undefined);
    if (isNodeError(error) && error.code === "EEXIST") {
      throw new AlriError(`Another ALRI process is recovering ${lockPath}.`, {
        code: "runtimeInstallFailed",
        hint: `Wait briefly and retry. If ${recoveryPath} remains after its owner exits, inspect it before removal.`,
      });
    }
    throw error;
  }

  try {
    const current = await readLockContents(lockPath);
    if (
      current.token !== expectedToken ||
      isProcessAlive(current.processId)
    ) {
      throw heldLockError(lockPath, current.processId);
    }
    await rm(lockPath, { force: true });
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") {
      throw error;
    }
  } finally {
    await recoveryFile.close().catch(() => undefined);
    await rm(recoveryPath, { force: true });
  }
}

function heldLockError(lockPath: string, processId: number): AlriError {
  return new AlriError(`Another ALRI operation holds ${lockPath}.`, {
    code: "runtimeInstallFailed",
    hint: `Wait for process ${processId} to finish and try again.`,
  });
}

function invalidRecoveryState(lockPath: string): AlriError {
  return new AlriError(`Unable to recover lock ${lockPath} safely.`, {
    code: "stateInvalid",
    hint: "Inspect the lock timestamp and owner before removing it manually.",
  });
}

async function readLockContents(lockPath: string): Promise<LockContents> {
  try {
    const value: unknown = JSON.parse(await readFile(lockPath, "utf8"));
    if (
      typeof value === "object" &&
      value !== null &&
      "token" in value &&
      typeof value.token === "string" &&
      "processId" in value &&
      typeof value.processId === "number" &&
      Number.isSafeInteger(value.processId) &&
      value.processId > 0 &&
      "createdAt" in value &&
      typeof value.createdAt === "string" &&
      !Number.isNaN(Date.parse(value.createdAt))
    ) {
      return {
        token: value.token,
        processId: value.processId,
        createdAt: value.createdAt,
      };
    }
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      throw error;
    }
  }

  throw new AlriError(`Lock file is invalid: ${lockPath}.`, {
    code: "stateInvalid",
    hint: "Inspect the lock and remove it only if no ALRI process is active.",
  });
}

function defaultIsProcessAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return isNodeError(error) && error.code === "EPERM";
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
