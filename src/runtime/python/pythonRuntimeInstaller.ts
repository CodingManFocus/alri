import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";

import { AlriError } from "../../domain/errors.js";
import type { CommandResult, CommandSpec } from "../../domain/process.js";
import { FileLock } from "../../infrastructure/fileLock.js";
import {
  parseInstalledPythonPackage,
  type InstalledPythonPackage,
} from "./installedPythonPackage.js";
import { NvidiaEnvironmentProbe } from "./nvidiaEnvironmentProbe.js";
import { NodePythonRuntimeFileSystem } from "./nodePythonRuntimeFileSystem.js";
import { PythonExecutableProbe } from "./pythonExecutableProbe.js";
import {
  activatePythonVirtualEnvironment,
  assertManagedPythonEnvironmentDirectory,
  assertManagedPythonEnvironmentsRoot,
  assertNoPendingPythonRuntimeTransaction,
  inspectPythonVirtualEnvironmentAlias,
} from "./pythonRuntimeActivation.js";
import {
  rethrowIfPythonRuntimeCancelled,
  throwIfPythonRuntimeCancelled,
} from "./pythonRuntimeCancellation.js";
import {
  assertCompatibleNvidiaEnvironment,
  assertCompatiblePython,
  assertSupportedRuntimeHost,
} from "./pythonRuntimeCompatibility.js";
import {
  createPythonRuntimeInstallPlan,
  managedPythonEnvironmentsDirectoryName,
  requireExactPackageVersion,
  requireInstallationDirectory,
} from "./pythonRuntimeInstallPlan.js";
import { createPythonRuntimeManifestMetadata } from "./pythonRuntimeManifest.js";
import type {
  NvidiaEnvironmentInfo,
  PythonExecutableInfo,
  PythonRuntimeCommandExecutor,
  PythonRuntimeCommandRunOptions,
  PythonRuntimeDefinition,
  PythonRuntimeFileSystem,
  PythonRuntimeInstallPlan,
  PythonRuntimeInstallRequest,
  PythonRuntimeInstallResult,
} from "./pythonRuntimeTypes.js";

const virtualEnvironmentCreationTimeoutMilliseconds = 10 * 60 * 1_000;
const packageInstallationTimeoutMilliseconds = 60 * 60 * 1_000;
const packageVerificationTimeoutMilliseconds = 30_000;

export interface PythonRuntimeInstallerDependencies {
  readonly commandExecutor: PythonRuntimeCommandExecutor;
  readonly fileSystem?: PythonRuntimeFileSystem;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: NodeJS.Architecture;
  readonly pythonExecutableCandidates?: readonly string[];
  readonly createId?: () => string;
  readonly acquireInstallLock?: (
    lockPath: string,
  ) => Promise<PythonRuntimeInstallLock>;
}

export interface PythonRuntimeInstallLock {
  release(): Promise<void>;
}

export class PythonRuntimeInstaller {
  private readonly fileSystem: PythonRuntimeFileSystem;
  private readonly platform: NodeJS.Platform;
  private readonly architecture: NodeJS.Architecture;
  private readonly pythonExecutableProbe: PythonExecutableProbe;
  private readonly nvidiaEnvironmentProbe: NvidiaEnvironmentProbe;
  private readonly createId: () => string;
  private readonly acquireInstallLock: (
    lockPath: string,
  ) => Promise<PythonRuntimeInstallLock>;

  public constructor(
    private readonly definition: PythonRuntimeDefinition,
    private readonly dependencies: PythonRuntimeInstallerDependencies,
  ) {
    this.fileSystem =
      dependencies.fileSystem ?? new NodePythonRuntimeFileSystem();
    this.platform = dependencies.platform ?? process.platform;
    this.architecture = dependencies.architecture ?? process.arch;
    this.pythonExecutableProbe = new PythonExecutableProbe(
      dependencies.commandExecutor,
    );
    this.nvidiaEnvironmentProbe = new NvidiaEnvironmentProbe(
      dependencies.commandExecutor,
    );
    this.createId = dependencies.createId ?? randomUUID;
    this.acquireInstallLock =
      dependencies.acquireInstallLock ??
      ((lockPath) => FileLock.acquire(lockPath));
  }

  public async install(
    request: PythonRuntimeInstallRequest,
  ): Promise<PythonRuntimeInstallResult> {
    throwIfPythonRuntimeCancelled(request.signal);
    assertSupportedRuntimeHost(
      this.definition,
      this.platform,
      this.architecture,
    );

    const packageVersion = requireExactPackageVersion(
      request.packageVersion ?? this.definition.defaultPackageVersion,
    );
    const installationDirectory = requireInstallationDirectory(
      request.installationDirectory,
    );
    const requestedPythonExecutable =
      request.pythonExecutablePath === undefined
        ? undefined
        : requireExplicitPythonExecutablePath(request.pythonExecutablePath);
    const python = await this.findSystemPython(
      requestedPythonExecutable,
      request.signal,
    );
    throwIfPythonRuntimeCancelled(request.signal);
    assertCompatiblePython(this.definition, python);
    const nvidiaEnvironment = await this.nvidiaEnvironmentProbe.probe(
      request.signal,
    );
    throwIfPythonRuntimeCancelled(request.signal);
    assertCompatibleNvidiaEnvironment(this.definition, nvidiaEnvironment);

    const plan = createPythonRuntimeInstallPlan({
      definition: this.definition,
      packageVersion,
      installationDirectory,
      systemPythonExecutablePath: python.executablePath,
    });
    await this.assertCanonicalExistingAncestor(plan.installationDirectory);
    await this.fileSystem.ensureDirectory(plan.installationDirectory);
    await this.assertCanonicalInstallationDirectory(
      plan.installationDirectory,
    );
    const lock = await this.acquireInstallLock(
      `${plan.virtualEnvironmentDirectory}.install.lock`,
    );
    let operationFailed = false;
    let operationError: unknown;
    try {
      const environmentsDirectory = join(
        plan.installationDirectory,
        managedPythonEnvironmentsDirectoryName,
      );
      await this.fileSystem.ensureDirectory(environmentsDirectory);
      await assertManagedPythonEnvironmentsRoot(
        this.fileSystem,
        environmentsDirectory,
      );
      const nextLinkPath = join(plan.installationDirectory, ".venv.next");
      const backupPath = join(plan.installationDirectory, ".venv.backup");
      await assertNoPendingPythonRuntimeTransaction(
        this.fileSystem,
        nextLinkPath,
        backupPath,
      );
      const existingAliasState =
        await inspectPythonVirtualEnvironmentAlias(
          this.fileSystem,
          plan.virtualEnvironmentDirectory,
          environmentsDirectory,
        );
      if (existingAliasState.kind === "legacyDirectory") {
        throw new AlriError(
          `Refusing to replace the legacy virtual environment directory at ${plan.virtualEnvironmentDirectory}.`,
          {
            code: "stateInvalid",
            hint: "Move or migrate the directory explicitly. ALRI only replaces relative links that it can prove stay inside its managed environments directory.",
          },
        );
      }

      if (
        existingAliasState.kind !== "missing" &&
        request.reinstall !== true
      ) {
        const installedPackage = await this.verifyExistingInstallation(
          plan,
          request.signal,
        );
        return this.createResult(
          plan,
          installedPackage,
          nvidiaEnvironment,
          true,
        );
      }

      const operationId = requireOperationId(this.createId());
      const candidateDirectory = join(environmentsDirectory, operationId);
      if (
        (await this.fileSystem.getPathKind(candidateDirectory)) !== "missing"
      ) {
        throw new AlriError(
          `Refusing to overwrite an existing managed Python environment candidate at ${candidateDirectory}.`,
          {
            code: "stateInvalid",
            hint: "Inspect the candidate and retry with a new installation operation.",
          },
        );
      }
      const candidatePlan = createPythonRuntimeInstallPlan({
        definition: this.definition,
        packageVersion,
        installationDirectory: plan.installationDirectory,
        systemPythonExecutablePath: python.executablePath,
        virtualEnvironmentDirectory: candidateDirectory,
      });

      try {
        await this.runChecked(
          candidatePlan.createVirtualEnvironmentCommand,
          `create the ${this.definition.displayName} candidate virtual environment`,
          "Install the OS package that provides Python venv/ensurepip. ALRI does not modify system Python.",
          request.signal,
          virtualEnvironmentCreationTimeoutMilliseconds,
        );
        await assertManagedPythonEnvironmentDirectory(
          this.fileSystem,
          environmentsDirectory,
          candidateDirectory,
        );
        await this.runChecked(
          candidatePlan.installPackageCommand,
          `install ${candidatePlan.packageRequirement}`,
          "Check network access and the documented Python/CUDA compatibility. ALRI does not install GPU drivers or CUDA.",
          request.signal,
          packageInstallationTimeoutMilliseconds,
        );
        await this.verifyInstallation(candidatePlan, request.signal);
        const installedPackage = await activatePythonVirtualEnvironment({
          fileSystem: this.fileSystem,
          aliasPath: plan.virtualEnvironmentDirectory,
          environmentsDirectory,
          candidateDirectory,
          nextLinkPath,
          backupPath,
          expectedPreviousState: existingAliasState,
          validateActivated: () =>
            this.verifyInstallation(plan, request.signal),
        });
        return this.createResult(
          plan,
          installedPackage,
          nvidiaEnvironment,
          false,
        );
      } catch (error) {
        try {
          await this.removeCandidateUnlessActive(
            plan.virtualEnvironmentDirectory,
            environmentsDirectory,
            candidateDirectory,
          );
        } catch (cleanupError) {
          throw new AlriError(
            `Unable to finish the failed ${this.definition.displayName} installation cleanup.`,
            {
              code: "stateInvalid",
              cause: new AggregateError(
                [error, cleanupError],
                "Python runtime installation and cleanup failed",
              ),
              hint: `Inspect ${candidateDirectory}; remove it only if ${plan.virtualEnvironmentDirectory} does not point to it.`,
            },
          );
        }
        throw error;
      }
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
            `The ${this.definition.displayName} operation failed and its installation lock could not be released.`,
            {
              code: "stateInvalid",
              cause: new AggregateError(
                [operationError, releaseError],
                "Python runtime operation and lock release failed",
              ),
              hint: "Preserve any backup link and inspect the lock before retrying.",
            },
          );
        }
        throw new AlriError(
          `The ${this.definition.displayName} operation completed, but its installation lock could not be released.`,
          {
            code: "stateInvalid",
            cause: releaseError,
            hint: "Inspect the lock ownership before removing it manually.",
          },
        );
      }
    }
  }

  private async assertCanonicalInstallationDirectory(
    installationDirectory: string,
  ): Promise<void> {
    if (
      (await this.fileSystem.getPathKind(installationDirectory)) !==
      "directory"
    ) {
      throw new AlriError(
        `Installation directory must be a real directory: ${installationDirectory}.`,
        { code: "stateInvalid" },
      );
    }
    const realInstallationDirectory = await this.fileSystem.realPath(
      installationDirectory,
    );
    if (
      normalize(realInstallationDirectory) !== normalize(installationDirectory)
    ) {
      throw new AlriError(
        `Installation directory must use its canonical path without symbolic-link ancestors: ${installationDirectory}.`,
        { code: "stateInvalid" },
      );
    }
  }

  private async assertCanonicalExistingAncestor(path: string): Promise<void> {
    let currentPath = path;
    for (;;) {
      const pathKind = await this.fileSystem.getPathKind(currentPath);
      if (pathKind === "missing") {
        const parentPath = dirname(currentPath);
        if (parentPath === currentPath) {
          throw new AlriError(
            `Unable to find a canonical existing ancestor for ${path}.`,
            { code: "stateInvalid" },
          );
        }
        currentPath = parentPath;
        continue;
      }
      if (pathKind !== "directory") {
        throw new AlriError(
          `Installation path ancestor must be a real directory: ${currentPath}.`,
          { code: "stateInvalid" },
        );
      }
      const realCurrentPath = await this.fileSystem.realPath(currentPath);
      if (normalize(realCurrentPath) !== normalize(currentPath)) {
        throw new AlriError(
          `Installation path ancestor must use its canonical path without symbolic links: ${currentPath}.`,
          { code: "stateInvalid" },
        );
      }
      return;
    }
  }

  private async removeCandidateUnlessActive(
    aliasPath: string,
    environmentsDirectory: string,
    candidateDirectory: string,
  ): Promise<void> {
    try {
      const aliasState = await inspectPythonVirtualEnvironmentAlias(
        this.fileSystem,
        aliasPath,
        environmentsDirectory,
      );
      if (
        aliasState.kind === "managedLink" &&
        aliasState.environmentDirectory === candidateDirectory
      ) {
        return;
      }
    } catch {
      return;
    }
    let candidateKind;
    try {
      await assertManagedPythonEnvironmentsRoot(
        this.fileSystem,
        environmentsDirectory,
      );
      candidateKind = await this.fileSystem.getPathKind(candidateDirectory);
      if (candidateKind === "directory") {
        await assertManagedPythonEnvironmentDirectory(
          this.fileSystem,
          environmentsDirectory,
          candidateDirectory,
        );
      }
    } catch {
      return;
    }
    if (candidateKind === "missing") {
      return;
    }
    if (candidateKind === "directory") {
      await this.fileSystem.removeDirectory(candidateDirectory);
      return;
    }
    await this.fileSystem.removePath(candidateDirectory);
  }

  private async findSystemPython(
    requestedExecutablePath: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<PythonExecutableInfo> {
    const candidates =
      requestedExecutablePath === undefined
        ? this.dependencies.pythonExecutableCandidates
        : [requestedExecutablePath];
    return candidates === undefined
      ? this.pythonExecutableProbe.findExecutable(undefined, signal)
      : this.pythonExecutableProbe.findExecutable(candidates, signal);
  }

  private async verifyExistingInstallation(
    plan: PythonRuntimeInstallPlan,
    signal: AbortSignal | undefined,
  ): Promise<InstalledPythonPackage> {
    try {
      return await this.verifyInstallation(plan, signal);
    } catch (error) {
      throw new AlriError(
        `The existing ${this.definition.displayName} environment is incomplete or does not contain ${plan.packageRequirement}.`,
        {
          code: "stateInvalid",
          cause: error,
          hint: "Retry with reinstall enabled to replace only the ALRI-managed virtual environment.",
        },
      );
    }
  }

  private async verifyInstallation(
    plan: PythonRuntimeInstallPlan,
    signal: AbortSignal | undefined,
  ): Promise<InstalledPythonPackage> {
    const result = await this.runChecked(
      plan.verifyPackageCommand,
      `verify ${plan.packageRequirement}`,
      "Retry the installation. The ALRI-managed virtual environment may be incomplete.",
      signal,
      packageVerificationTimeoutMilliseconds,
    );
    const installedPackage = parseInstalledPythonPackage(result.stdout);
    if (installedPackage.distributionVersion !== plan.packageVersion) {
      throw new AlriError(
        `Expected ${plan.packageRequirement}, but the environment contains ${this.definition.packageName}==${installedPackage.distributionVersion}.`,
        { code: "runtimeInstallFailed" },
      );
    }
    if (!installedPackage.moduleAvailable) {
      throw new AlriError(
        `${this.definition.importName} is not importable after installing ${plan.packageRequirement}.`,
        { code: "runtimeInstallFailed" },
      );
    }
    if (
      installedPackage.prefix === installedPackage.basePrefix ||
      installedPackage.prefix.trim().length === 0
    ) {
      throw new AlriError(
        `${plan.packageRequirement} was not verified inside an isolated virtual environment.`,
        { code: "runtimeInstallFailed" },
      );
    }
    const expectedPrefix = normalize(
      await this.fileSystem.realPath(plan.virtualEnvironmentDirectory),
    );
    if (normalize(installedPackage.prefix) !== expectedPrefix) {
      throw new AlriError(
        `${plan.packageRequirement} was verified in ${installedPackage.prefix}, not the planned environment ${expectedPrefix}.`,
        { code: "runtimeInstallFailed" },
      );
    }
    if (!(await this.fileSystem.isExecutableFile(plan.serverExecutablePath))) {
      throw new AlriError(
        `${plan.packageRequirement} did not install an executable regular-file server entry point at ${plan.serverExecutablePath}.`,
        { code: "runtimeInstallFailed" },
      );
    }

    return installedPackage;
  }

  private async runChecked(
    command: CommandSpec,
    operation: string,
    hint: string,
    signal: AbortSignal | undefined,
    timeoutMilliseconds: number,
  ): Promise<CommandResult> {
    throwIfPythonRuntimeCancelled(signal);
    let result: CommandResult;
    try {
      const options: PythonRuntimeCommandRunOptions = {
        ...(signal === undefined ? {} : { signal }),
        timeoutMilliseconds,
      };
      result = await this.dependencies.commandExecutor.run(
        command,
        options,
      );
    } catch (error) {
      rethrowIfPythonRuntimeCancelled(error, signal);
      throw new AlriError(
        `Unable to ${operation}: ${errorMessage(error)}`,
        { code: "runtimeInstallFailed", cause: error, hint },
      );
    }
    throwIfPythonRuntimeCancelled(signal);

    if (result.exitCode !== 0) {
      throw new AlriError(
        `Unable to ${operation}${formatCommandFailure(result)}.`,
        { code: "runtimeInstallFailed", hint },
      );
    }
    return result;
  }

  private createResult(
    plan: PythonRuntimeInstallPlan,
    installedPackage: InstalledPythonPackage,
    nvidiaEnvironment: NvidiaEnvironmentInfo,
    reused: boolean,
  ): PythonRuntimeInstallResult {
    const manifestMetadata = createPythonRuntimeManifestMetadata(
      this.definition,
      plan,
      installedPackage,
      nvidiaEnvironment,
      this.architecture,
    );
    return {
      installationDirectory: plan.installationDirectory,
      virtualEnvironmentDirectory: plan.virtualEnvironmentDirectory,
      pythonExecutablePath: plan.virtualEnvironmentPythonPath,
      serverExecutablePath: plan.serverExecutablePath,
      reused,
      manifestMetadata,
    };
  }
}

function requireOperationId(value: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(value)) {
    throw new AlriError("Unable to create a safe runtime installation ID.", {
      code: "runtimeInstallFailed",
    });
  }
  return value;
}

function requireExplicitPythonExecutablePath(value: string): string {
  if (
    value.length === 0 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value) ||
    !isAbsolute(value) ||
    resolve(value) !== value
  ) {
    throw new AlriError(
      "Python executable path must be a normalized absolute path with no surrounding whitespace or control characters.",
      { code: "invalidArguments" },
    );
  }
  return value;
}

function formatCommandFailure(result: CommandResult): string {
  const diagnostic = (result.stderr.trim() || result.stdout.trim())
    .replace(/\s+/gu, " ")
    .slice(0, 500);
  const exit = ` (exit ${String(result.exitCode)})`;
  return diagnostic.length === 0 ? exit : `${exit}: ${diagnostic}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
