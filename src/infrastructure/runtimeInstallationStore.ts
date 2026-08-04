import { mkdir, readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

import {
  createTargetKey,
  parseRuntimeInstallManifest,
  type RuntimeInstallManifest,
  type RuntimeInstallTarget,
} from "../domain/installation.js";
import { AlriError } from "../domain/errors.js";
import type { RuntimeName } from "../domain/runtime.js";
import type { AppPaths } from "./appPaths.js";
import { FileLock } from "./fileLock.js";
import { JsonFileStore } from "./jsonFileStore.js";

interface RuntimeSelections {
  readonly schemaVersion: 1;
  readonly selections: Readonly<Partial<Record<RuntimeName, string>>>;
}

export interface InstalledRuntime {
  readonly directory: string;
  readonly manifest: RuntimeInstallManifest;
}

export interface RuntimeSelectionLock {
  release(): Promise<void>;
}

export interface RuntimeInstallationStoreDependencies {
  readonly acquireSelectionLock?: (
    lockPath: string,
  ) => Promise<RuntimeSelectionLock>;
}

export class RuntimeInstallationStore {
  private readonly selectionStore: JsonFileStore<RuntimeSelections>;
  private readonly acquireSelectionLock: (
    lockPath: string,
  ) => Promise<RuntimeSelectionLock>;

  public constructor(
    private readonly paths: AppPaths,
    dependencies: RuntimeInstallationStoreDependencies = {},
  ) {
    this.selectionStore = new JsonFileStore<RuntimeSelections>(
      join(paths.stateDirectory, "runtimeSelections.json"),
    );
    this.acquireSelectionLock =
      dependencies.acquireSelectionLock ??
      ((lockPath) => FileLock.acquire(lockPath));
  }

  public getInstallationDirectory(target: RuntimeInstallTarget): string {
    return join(
      this.paths.runtimesDirectory,
      target.runtime,
      toSafePathSegment(target.version),
      createTargetKey(target),
    );
  }

  public async readInstallation(
    directory: string,
  ): Promise<InstalledRuntime | undefined> {
    try {
      const manifestPath = join(directory, "manifest.json");
      const value: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
      const manifest = parseRuntimeInstallManifest(value, manifestPath);
      return { directory, manifest };
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  public async list(runtime?: RuntimeName): Promise<readonly InstalledRuntime[]> {
    const runtimeDirectories = runtime
      ? [runtime]
      : await readDirectoryNames(this.paths.runtimesDirectory);
    const installations: InstalledRuntime[] = [];

    for (const runtimeDirectory of runtimeDirectories) {
      const versionRoot = join(this.paths.runtimesDirectory, runtimeDirectory);
      const versions = await readDirectoryNames(versionRoot);
      for (const version of versions) {
        const targetRoot = join(versionRoot, version);
        const targets = await readDirectoryNames(targetRoot);
        for (const target of targets) {
          const installation = await this.readInstallation(join(targetRoot, target));
          if (
            installation !== undefined &&
            (runtime === undefined || installation.manifest.runtime === runtime)
          ) {
            installations.push(installation);
          }
        }
      }
    }

    return installations.sort((left, right) =>
      right.manifest.installedAt.localeCompare(left.manifest.installedAt),
    );
  }

  public async select(installation: InstalledRuntime): Promise<void> {
    const relativeManifestPath = relative(
      this.paths.runtimesDirectory,
      join(installation.directory, "manifest.json"),
    );
    if (!isSafeRelativePath(relativeManifestPath)) {
      throw new Error("Installation is outside the managed runtimes directory.");
    }

    await mkdir(this.paths.stateDirectory, { recursive: true });
    const lock = await this.acquireSelectionLock(
      join(this.paths.stateDirectory, "runtimeSelections.lock"),
    );
    let operationFailed = false;
    let operationError: unknown;
    try {
      const current = await this.selectionStore.read({
        schemaVersion: 1,
        selections: {},
      });
      await this.selectionStore.write({
        schemaVersion: 1,
        selections: {
          ...current.selections,
          [installation.manifest.runtime]: relativeManifestPath,
        },
      });
    } catch (error) {
      operationFailed = true;
      operationError = error;
      throw error;
    } finally {
      try {
        await lock.release();
      } catch (releaseError) {
        if (operationFailed) {
          throw new AlriError(
            "Runtime selection update failed and its lock could not be released.",
            {
              code: "stateInvalid",
              cause: new AggregateError(
                [operationError, releaseError],
                "Runtime selection and lock release failed",
              ),
              hint: "Inspect the runtime selection state and lock before retrying.",
            },
          );
        }
        throw new AlriError(
          "Runtime selection was updated, but its lock could not be released.",
          {
            code: "stateInvalid",
            cause: releaseError,
            hint: "Inspect the runtime selection lock before retrying.",
          },
        );
      }
    }
  }

  public async getSelected(
    runtime: RuntimeName,
  ): Promise<InstalledRuntime | undefined> {
    const state = await this.selectionStore.read({
      schemaVersion: 1,
      selections: {},
    });
    if (state.schemaVersion !== 1) {
      return undefined;
    }

    const relativeManifestPath = state.selections[runtime];
    if (
      relativeManifestPath === undefined ||
      !isSafeRelativePath(relativeManifestPath)
    ) {
      return undefined;
    }

    const manifestPath = resolve(
      this.paths.runtimesDirectory,
      relativeManifestPath,
    );
    const directory = resolve(manifestPath, "..");
    return this.readInstallation(directory);
  }
}

async function readDirectoryNames(directory: string): Promise<readonly string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

function isSafeRelativePath(value: string): boolean {
  return (
    !isAbsolute(value) &&
    value !== ".." &&
    !value.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
  );
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function toSafePathSegment(value: string): string {
  if (
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(value) &&
    value !== "." &&
    value !== ".."
  ) {
    return value;
  }

  return `encoded-${Buffer.from(value, "utf8").toString("base64url")}`;
}
