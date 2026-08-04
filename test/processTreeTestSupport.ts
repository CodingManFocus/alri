import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { CommandSpec } from "../src/domain/process.js";

export interface DescendantProcessIds {
  readonly parentProcessId: number;
  readonly descendantProcessId: number;
}

export interface DescendantProcessFixture {
  readonly command: CommandSpec;
  readProcessIds(): Promise<DescendantProcessIds>;
  dispose(): Promise<void>;
}

export async function createDescendantProcessFixture(): Promise<DescendantProcessFixture> {
  const directoryPath = await mkdtemp(join(tmpdir(), "alri-process-tree-"));
  const processIdsPath = join(directoryPath, "process-ids.json");
  const descendantSource = [
    "process.on('SIGINT', () => undefined);",
    "process.on('SIGTERM', () => undefined);",
    "setInterval(() => undefined, 1_000);",
  ].join("");
  const parentSource = [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    "process.on('SIGINT', () => undefined);",
    "process.on('SIGTERM', () => undefined);",
    `const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(descendantSource)}], { stdio: 'ignore' });`,
    `writeFileSync(${JSON.stringify(processIdsPath)}, JSON.stringify({ parentProcessId: process.pid, descendantProcessId: descendant.pid }));`,
    "setInterval(() => undefined, 1_000);",
  ].join("");

  let knownProcessIds: DescendantProcessIds | undefined;
  const readProcessIds = async (): Promise<DescendantProcessIds> => {
    if (knownProcessIds !== undefined) {
      return knownProcessIds;
    }
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      try {
        const value: unknown = JSON.parse(await readFile(processIdsPath, "utf8"));
        if (isProcessIds(value)) {
          knownProcessIds = value;
          return value;
        }
      } catch {
        // The parent may still be starting or writing the fixture file.
      }
      await delay(10);
    }
    throw new Error("Timed out waiting for the descendant process fixture.");
  };

  return {
    command: {
      executablePath: process.execPath,
      arguments: ["-e", parentSource],
    },
    readProcessIds,
    dispose: async () => {
      try {
        const processIds = await readProcessIds();
        killFixtureProcesses(processIds);
      } catch {
        // No process was started, or both fixture processes already exited.
      }
      await rm(directoryPath, { force: true, recursive: true });
    },
  };
}

export function isProcessRunning(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitForProcessToStop(
  processId: number,
  timeoutMilliseconds = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    if (!isProcessRunning(processId)) {
      return;
    }
    await delay(10);
  }
  throw new Error(`Process ${processId} remained alive after termination.`);
}

function isProcessIds(value: unknown): value is DescendantProcessIds {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    isProcessId(record.parentProcessId) &&
    isProcessId(record.descendantProcessId)
  );
}

function isProcessId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function killFixtureProcesses(processIds: DescendantProcessIds): void {
  if (process.platform !== "win32") {
    try {
      process.kill(-processIds.parentProcessId, "SIGKILL");
      return;
    } catch {
      // Fall through so either surviving process is still cleaned up directly.
    }
  }
  for (const processId of [
    processIds.descendantProcessId,
    processIds.parentProcessId,
  ]) {
    try {
      process.kill(processId, "SIGKILL");
    } catch {
      // The process already exited.
    }
  }
}
