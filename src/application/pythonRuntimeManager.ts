import { mkdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import {
  parseRuntimeInstallManifest,
  type RuntimeInstallManifest,
  type RuntimeInstallTarget,
} from "../domain/installation.js";
import { AlriError } from "../domain/errors.js";
import { FileLock } from "../infrastructure/fileLock.js";
import { JsonFileStore } from "../infrastructure/jsonFileStore.js";
import {
  type InstalledRuntime,
  type RuntimeInstallationStore,
} from "../infrastructure/runtimeInstallationStore.js";
import { assertSupportedRuntimeHost } from "../runtime/python/pythonRuntimeCompatibility.js";
import {
  requireExactPackageVersion,
  virtualEnvironmentDirectoryName,
} from "../runtime/python/pythonRuntimeInstallPlan.js";
import type {
  PythonRuntimeDefinition,
  PythonRuntimeInstallRequest,
  PythonRuntimeInstallResult,
  PythonRuntimeManifestMetadata,
  PythonRuntimeName,
} from "../runtime/python/pythonRuntimeTypes.js";
import { packageVersion as alriVersion } from "../version.js";

export interface ManagedPythonRuntimeInstallRequest {
  readonly runtime: PythonRuntimeName;
  readonly packageVersion?: string;
  readonly pythonExecutablePath?: string;
  readonly reinstall?: boolean;
  readonly signal?: AbortSignal;
}

export interface ManagedPythonRuntimeInstallResult extends InstalledRuntime {
  readonly reused: boolean;
}

/** Keeps the application port independent from the concrete raw installer. */
export interface PythonRuntimeManagerInstallerRequest
  extends PythonRuntimeInstallRequest {
  readonly signal?: AbortSignal;
}

export interface PythonRuntimeManagerInstaller {
  install(
    request: PythonRuntimeManagerInstallerRequest,
  ): Promise<PythonRuntimeInstallResult>;
}

export interface PythonRuntimeManagerRegistration {
  readonly definition: PythonRuntimeDefinition;
  readonly installer: PythonRuntimeManagerInstaller;
}

export type PythonRuntimeManagerRegistrations = Readonly<
  Record<PythonRuntimeName, PythonRuntimeManagerRegistration>
>;

export interface PythonRuntimeManagerLock {
  release(): Promise<void>;
}

type PythonRuntimeInstallationStore = Pick<
  RuntimeInstallationStore,
  "getInstallationDirectory" | "readInstallation" | "select"
>;

export interface PythonRuntimeManagerDependencies {
  readonly installationStore: PythonRuntimeInstallationStore;
  readonly registrations: PythonRuntimeManagerRegistrations;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: NodeJS.Architecture;
  readonly now?: () => Date;
  readonly acquireInstallLock?: (
    lockPath: string,
  ) => Promise<PythonRuntimeManagerLock>;
  readonly writeJsonFile?: (
    filePath: string,
    value: unknown,
  ) => Promise<void>;
}

export class PythonRuntimeManager {
  private readonly platform: NodeJS.Platform;
  private readonly architecture: NodeJS.Architecture;
  private readonly now: () => Date;
  private readonly acquireInstallLock: (
    lockPath: string,
  ) => Promise<PythonRuntimeManagerLock>;
  private readonly writeJsonFile: (
    filePath: string,
    value: unknown,
  ) => Promise<void>;

  public constructor(
    private readonly dependencies: PythonRuntimeManagerDependencies,
  ) {
    this.platform = dependencies.platform ?? process.platform;
    this.architecture = dependencies.architecture ?? process.arch;
    this.now = dependencies.now ?? (() => new Date());
    this.acquireInstallLock =
      dependencies.acquireInstallLock ??
      ((lockPath) => FileLock.acquire(lockPath));
    this.writeJsonFile =
      dependencies.writeJsonFile ?? writeJsonFileAtomically;
  }

  public async install(
    request: ManagedPythonRuntimeInstallRequest,
  ): Promise<ManagedPythonRuntimeInstallResult> {
    const registration = this.requireRegistration(request.runtime);
    const definition = registration.definition;
    assertSupportedRuntimeHost(
      definition,
      this.platform,
      this.architecture,
    );
    const packageVersion = requireExactPackageVersion(
      request.packageVersion ?? definition.defaultPackageVersion,
    );
    const target: RuntimeInstallTarget = {
      runtime: definition.runtime,
      version: packageVersion,
      backend: "cuda",
      variant: definition.cudaWheelVariant,
      platform: "linux",
      architecture: this.architecture,
    };
    const installationDirectory =
      this.dependencies.installationStore.getInstallationDirectory(target);
    const managedRuntimesDirectory = requireManagedRuntimesDirectory(
      installationDirectory,
      definition,
    );

    request.signal?.throwIfAborted();
    await mkdir(managedRuntimesDirectory, { recursive: true });
    const lock = await this.acquireInstallLock(
      join(managedRuntimesDirectory, ".python-runtime-manager.lock"),
    );
    let operationFailed = false;
    let operationError: unknown;
    try {
      request.signal?.throwIfAborted();
      await mkdir(installationDirectory, { recursive: true });
      const existing =
        await this.dependencies.installationStore.readInstallation(
          installationDirectory,
        );

      const rawRequest: PythonRuntimeManagerInstallerRequest = {
        installationDirectory,
        packageVersion,
        ...(request.pythonExecutablePath === undefined
          ? {}
          : { pythonExecutablePath: request.pythonExecutablePath }),
        ...(request.reinstall === undefined
          ? {}
          : { reinstall: request.reinstall }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      };
      const rawResult = await registration.installer.install(rawRequest);
      request.signal?.throwIfAborted();
      assertRawResultMatchesTarget(
        rawResult,
        installationDirectory,
        target,
        definition,
      );
      const installedAt =
        existing !== undefined &&
        rawResult.reused &&
        manifestMatchesTarget(existing.manifest, target, definition)
          ? existing.manifest.installedAt
          : requireCurrentIsoDate(this.now, definition);

      await this.writeJsonFile(
        join(installationDirectory, "python-runtime.json"),
        rawResult.manifestMetadata,
      );
      request.signal?.throwIfAborted();

      const manifest = createRuntimeInstallManifest(
        target,
        definition,
        rawResult.manifestMetadata,
        installedAt,
      );
      await this.writeJsonFile(
        join(installationDirectory, "manifest.json"),
        manifest,
      );
      request.signal?.throwIfAborted();

      const installed =
        await this.dependencies.installationStore.readInstallation(
          installationDirectory,
        );
      if (installed === undefined) {
        throw new AlriError(
          `Installed ${definition.displayName} manifest is missing.`,
          { code: "runtimeInstallFailed" },
        );
      }
      assertManifestMatchesTarget(installed.manifest, target, definition);
      await this.dependencies.installationStore.select(installed);
      return { ...installed, reused: rawResult.reused };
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
            `The ${definition.displayName} operation failed and its manager lock could not be released.`,
            {
              code: "stateInvalid",
              cause: new AggregateError(
                [operationError, releaseError],
                "Python runtime manager operation and lock release failed",
              ),
              hint: `Inspect ${managedRuntimesDirectory} and its manager lock before retrying.`,
            },
          );
        }
        throw new AlriError(
          `The ${definition.displayName} operation completed, but its manager lock could not be released.`,
          {
            code: "stateInvalid",
            cause: releaseError,
            hint: `Inspect ${managedRuntimesDirectory} and its manager lock before retrying.`,
          },
        );
      }
    }
  }

  private requireRegistration(
    runtime: PythonRuntimeName,
  ): PythonRuntimeManagerRegistration {
    const registration = this.dependencies.registrations[runtime] as
      | PythonRuntimeManagerRegistration
      | undefined;
    if (registration === undefined) {
      throw new AlriError(
        `No Python runtime installer is registered for ${runtime}.`,
        {
          code: "stateInvalid",
          hint: "Register the runtime definition and installer before retrying.",
        },
      );
    }
    if (registration.definition.runtime !== runtime) {
      throw new AlriError(
        `Python runtime registration ${runtime} contains a ${registration.definition.runtime} definition.`,
        {
          code: "stateInvalid",
          hint: "Fix the application runtime registration before retrying.",
        },
      );
    }
    return registration;
  }
}

function createRuntimeInstallManifest(
  target: RuntimeInstallTarget,
  definition: PythonRuntimeDefinition,
  metadata: PythonRuntimeManifestMetadata,
  installedAt: string,
): RuntimeInstallManifest {
  const value = {
    schemaVersion: 1,
    installId: `${target.runtime}@${target.version}/${target.platform}-${target.architecture}-${target.backend}-${definition.cudaWheelVariant}`,
    ...target,
    executables: {
      python: metadata.python.executableRelativePath,
      server: metadata.serverEntryPoint.executableRelativePath,
    },
    capabilities: [...metadata.capabilities],
    assets: [],
    installedAt,
    alriVersion,
  };
  const manifest = parseRuntimeInstallManifest(
    value,
    `generated ${definition.displayName} runtime install manifest`,
  );
  assertManifestMatchesTarget(manifest, target, definition);
  return manifest;
}

function assertRawResultMatchesTarget(
  result: PythonRuntimeInstallResult,
  installationDirectory: string,
  target: RuntimeInstallTarget,
  definition: PythonRuntimeDefinition,
): void {
  const metadata = result.manifestMetadata;
  const expectedVirtualEnvironmentDirectory = join(
    installationDirectory,
    virtualEnvironmentDirectoryName,
  );
  const expectedPythonRelativePath = join(
    virtualEnvironmentDirectoryName,
    "bin",
    "python",
  );
  const expectedServerRelativePath = join(
    virtualEnvironmentDirectoryName,
    "bin",
    definition.serverEntryPoint.executableName,
  );
  const matches =
    samePath(result.installationDirectory, installationDirectory) &&
    samePath(
      result.virtualEnvironmentDirectory,
      expectedVirtualEnvironmentDirectory,
    ) &&
    samePath(
      result.pythonExecutablePath,
      join(installationDirectory, expectedPythonRelativePath),
    ) &&
    samePath(
      result.serverExecutablePath,
      join(installationDirectory, expectedServerRelativePath),
    ) &&
    metadata.schemaVersion === 1 &&
    metadata.runtime === target.runtime &&
    metadata.runtimeVersion === target.version &&
    metadata.package.name === definition.packageName &&
    metadata.package.version === target.version &&
    metadata.package.cudaVariant === definition.cudaWheelVariant &&
    metadata.platform === "linux" &&
    metadata.architecture === target.architecture &&
    metadata.backend === "cuda" &&
    metadata.virtualEnvironmentRelativePath ===
      virtualEnvironmentDirectoryName &&
    metadata.python.executableRelativePath === expectedPythonRelativePath &&
    metadata.serverEntryPoint.kind === definition.serverEntryPoint.kind &&
    metadata.serverEntryPoint.executableRelativePath ===
      expectedServerRelativePath &&
    sameStrings(
      metadata.serverEntryPoint.leadingArguments,
      definition.serverEntryPoint.leadingArguments,
    ) &&
    sameStrings(metadata.capabilities, definition.capabilities);
  if (!matches) {
    throw new AlriError(
      `${definition.displayName} installer returned metadata outside the requested managed target.`,
      {
        code: "runtimeInstallFailed",
        hint: `Inspect ${installationDirectory}; ALRI did not publish its common manifest.`,
      },
    );
  }
}

function assertManifestMatchesTarget(
  manifest: RuntimeInstallManifest,
  target: RuntimeInstallTarget,
  definition: PythonRuntimeDefinition,
): void {
  if (manifestMatchesTarget(manifest, target, definition)) {
    return;
  }
  throw new AlriError(
    `The managed ${definition.displayName} manifest does not match its installation target.`,
    {
      code: "stateInvalid",
      hint: "Inspect the installation and retry with reinstall enabled.",
    },
  );
}

function manifestMatchesTarget(
  manifest: RuntimeInstallManifest,
  target: RuntimeInstallTarget,
  definition: PythonRuntimeDefinition,
): boolean {
  const expectedExecutables = {
    python: join(virtualEnvironmentDirectoryName, "bin", "python"),
    server: join(
      virtualEnvironmentDirectoryName,
      "bin",
      definition.serverEntryPoint.executableName,
    ),
  };
  const executableEntries = Object.entries(manifest.executables);
  return (
    manifest.runtime === target.runtime &&
    manifest.version === target.version &&
    manifest.backend === target.backend &&
    manifest.variant === target.variant &&
    manifest.platform === target.platform &&
    manifest.architecture === target.architecture &&
    executableEntries.length === 2 &&
    manifest.executables.python === expectedExecutables.python &&
    manifest.executables.server === expectedExecutables.server &&
    sameStrings(manifest.capabilities, definition.capabilities)
  );
}

function sameStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function samePath(left: string, right: string): boolean {
  return resolve(left) === resolve(right);
}

function requireManagedRuntimesDirectory(
  installationDirectory: string,
  definition: PythonRuntimeDefinition,
): string {
  const normalizedInstallationDirectory = resolve(installationDirectory);
  const versionDirectory = dirname(normalizedInstallationDirectory);
  const runtimeDirectory = dirname(versionDirectory);
  const runtimesDirectory = dirname(runtimeDirectory);
  if (
    basename(runtimeDirectory) !== definition.runtime ||
    runtimeDirectory === runtimesDirectory ||
    versionDirectory === runtimeDirectory ||
    normalizedInstallationDirectory === versionDirectory
  ) {
    throw new AlriError(
      `${definition.displayName} target is outside the managed runtime directory layout.`,
      {
        code: "stateInvalid",
        hint: "Use RuntimeInstallationStore to derive the installation target.",
      },
    );
  }
  return runtimesDirectory;
}

function requireCurrentIsoDate(
  now: () => Date,
  definition: PythonRuntimeDefinition,
): string {
  const current = now();
  if (!(current instanceof Date) || Number.isNaN(current.getTime())) {
    throw new AlriError(
      `Unable to record a valid installation time for ${definition.displayName}.`,
      {
        code: "stateInvalid",
        hint: "Check the system clock and retry.",
      },
    );
  }
  return current.toISOString();
}

async function writeJsonFileAtomically(
  filePath: string,
  value: unknown,
): Promise<void> {
  await new JsonFileStore<unknown>(filePath).write(value);
}
