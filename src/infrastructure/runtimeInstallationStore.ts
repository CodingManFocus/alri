import { mkdir, readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

import {
  createTargetKey,
  parseRuntimeInstallManifest,
  type RuntimeInstallManifest,
  type RuntimeInstallTarget,
} from "../domain/installation.js";
import { AlriError } from "../domain/errors.js";
import { isRuntimeName, type RuntimeName } from "../domain/runtime.js";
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
  private readonly selectionStore: JsonFileStore<unknown>;
  private readonly acquireSelectionLock: (
    lockPath: string,
  ) => Promise<RuntimeSelectionLock>;

  public constructor(
    private readonly paths: AppPaths,
    dependencies: RuntimeInstallationStoreDependencies = {},
  ) {
    this.selectionStore = new JsonFileStore<unknown>(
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
    validateRuntimeName(runtime);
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
          if (installation !== undefined) {
            this.assertCanonicalInstallation(installation);
            if (
              runtime === undefined ||
              installation.manifest.runtime === runtime
            ) {
              installations.push(installation);
            }
          }
        }
      }
    }

    return installations.sort((left, right) =>
      right.manifest.installedAt.localeCompare(left.manifest.installedAt),
    );
  }

  public async select(installation: InstalledRuntime): Promise<void> {
    this.assertCanonicalInstallation(installation);
    const relativeManifestPath = relative(
      this.paths.runtimesDirectory,
      join(installation.directory, "manifest.json"),
    );
    const validatedManifestPath = parseSelectionManifestPath(
      relativeManifestPath,
      installation.manifest.runtime,
    );

    await mkdir(this.paths.stateDirectory, { recursive: true });
    const lock = await this.acquireSelectionLock(
      join(this.paths.stateDirectory, "runtimeSelections.lock"),
    );
    let operationFailed = false;
    let operationError: unknown;
    try {
      const current = await this.readSelections();
      await this.selectionStore.write({
        schemaVersion: 1,
        selections: {
          ...current.selections,
          [installation.manifest.runtime]: validatedManifestPath,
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
    validateRuntimeName(runtime);
    const state = await this.readSelections();

    const relativeManifestPath = state.selections[runtime];
    if (relativeManifestPath === undefined) {
      return undefined;
    }

    const manifestPath = resolve(
      this.paths.runtimesDirectory,
      relativeManifestPath,
    );
    const directory = resolve(manifestPath, "..");
    const installation = await this.readInstallation(directory);
    if (
      installation !== undefined &&
      installation.manifest.runtime !== runtime
    ) {
      throw new AlriError(
        `The selected ${runtime} state points to a ${installation.manifest.runtime} installation.`,
        {
          code: "stateInvalid",
          hint: `Reinstall or reselect ${runtime} to repair runtimeSelections.json.`,
        },
      );
    }
    if (installation !== undefined) {
      this.assertCanonicalInstallation(installation);
    }
    return installation;
  }

  private async readSelections(): Promise<RuntimeSelections> {
    const value = await this.selectionStore.read({
      schemaVersion: 1,
      selections: {},
    });
    return parseRuntimeSelections(value);
  }

  private assertCanonicalInstallation(installation: InstalledRuntime): void {
    const manifest = installation.manifest;
    const target: RuntimeInstallTarget = {
      runtime: manifest.runtime,
      version: manifest.version,
      backend: manifest.backend,
      ...(manifest.variant === undefined
        ? {}
        : { variant: manifest.variant }),
      platform: manifest.platform,
      architecture: manifest.architecture,
    };
    const expectedDirectory = this.getInstallationDirectory(target);
    if (resolve(installation.directory) !== resolve(expectedDirectory)) {
      throw new AlriError(
        `Runtime manifest is outside its canonical installation directory: ${installation.directory}`,
        {
          code: "stateInvalid",
          hint: "Move or reinstall the runtime under its version and target directory before selecting it.",
        },
      );
    }
  }
}

function validateRuntimeName(runtime: RuntimeName | undefined): void {
  if (runtime !== undefined && !isRuntimeName(runtime)) {
    throw new AlriError(`Unsupported runtime: ${String(runtime)}`, {
      code: "unsupportedRuntime",
      hint: "Choose llama.cpp, sglang, or vllm.",
    });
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

function parseRuntimeSelections(value: unknown): RuntimeSelections {
  if (!isRecord(value)) {
    throw invalidRuntimeSelections("expected an object");
  }
  const keys = Object.keys(value);
  if (
    keys.length !== 2 ||
    !keys.includes("schemaVersion") ||
    !keys.includes("selections") ||
    value.schemaVersion !== 1 ||
    !isRecord(value.selections)
  ) {
    throw invalidRuntimeSelections(
      "expected schemaVersion 1 and a selections object",
    );
  }

  const selections: Partial<Record<RuntimeName, string>> = {};
  for (const [runtime, manifestPath] of Object.entries(value.selections)) {
    if (!isRuntimeName(runtime)) {
      throw invalidRuntimeSelections(`unsupported runtime key ${runtime}`);
    }
    selections[runtime] = parseSelectionManifestPath(manifestPath, runtime);
  }
  return { schemaVersion: 1, selections };
}

function parseSelectionManifestPath(
  value: unknown,
  runtime: RuntimeName,
): string {
  if (typeof value !== "string") {
    throw invalidRuntimeSelections(
      `selection for ${runtime} must be a relative manifest path`,
    );
  }
  const segments = value.split(/[\\/]/u);
  if (
    segments.length !== 4 ||
    segments[0] !== runtime ||
    !isSafeManagedPathSegment(segments[1]) ||
    !isSafeManagedPathSegment(segments[2]) ||
    segments[3] !== "manifest.json"
  ) {
    throw invalidRuntimeSelections(
      `selection for ${runtime} must match ${runtime}/<version>/<target>/manifest.json`,
    );
  }
  return join(segments[0], segments[1], segments[2], segments[3]);
}

function isSafeManagedPathSegment(value: string | undefined): value is string {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidRuntimeSelections(reason: string): AlriError {
  return new AlriError(`Invalid runtime selection state: ${reason}.`, {
    code: "stateInvalid",
    hint: "Move runtimeSelections.json aside, then reinstall or reselect the runtime.",
  });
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
