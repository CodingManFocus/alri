import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { AlriError } from "../../domain/errors.js";
import type {
  InstalledAsset,
  RuntimeInstallManifest,
  RuntimeInstallTarget,
} from "../../domain/installation.js";
import type { CommandResult, CommandSpec } from "../../domain/process.js";
import {
  silentProgressReporter,
  type ProgressReporter,
} from "../../domain/progress.js";
import type { RuntimeBackend } from "../../domain/runtime.js";
import type { AppPaths } from "../../infrastructure/appPaths.js";
import { ensureAppPaths } from "../../infrastructure/appPaths.js";
import { FileLock } from "../../infrastructure/fileLock.js";
import {
  RuntimeInstallationStore,
  type InstalledRuntime,
} from "../../infrastructure/runtimeInstallationStore.js";
import { packageVersion } from "../../version.js";
import {
  LlamaCppInstallationVerifier,
  type LlamaCppCommandExecutor,
  type LlamaCppCommandRunOptions,
} from "./llamaCppInstallationVerifier.js";
import {
  createLlamaCppSourceBuildPlan,
  createLlamaCppSourceCheckoutPlan,
  llamaCppRepositoryUrl,
  type LlamaCppSourceBuildPlan,
  type LlamaCppSourceBuildRequest,
  type LlamaCppSourceCheckoutPlan,
} from "./llamaCppSourceBuildPlanner.js";
import {
  detectLlamaCppSourceBuildDialect,
  type LlamaCppSourceBuildDialect,
  type LlamaCppSourceBuildDialectName,
} from "./llamaCppSourceDialect.js";

export interface LlamaCppSourceInstallRequest {
  readonly tag: string;
  readonly backend?: RuntimeBackend;
  readonly jobs?: number;
  readonly syclPrecision?: "fp32" | "fp16";
  readonly nativeOptimization?: boolean;
  readonly cmakeDefinitions?: Readonly<
    Record<string, string | number | boolean>
  >;
  readonly gitExecutable?: string;
  readonly cmakeExecutable?: string;
  readonly buildTimeoutMilliseconds?: number;
  readonly reinstall?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: ProgressReporter;
}

interface SourceInstallationStore {
  getInstallationDirectory(target: RuntimeInstallTarget): string;
  readInstallation(directory: string): Promise<InstalledRuntime | undefined>;
  select(installation: InstalledRuntime): Promise<void>;
}

interface SourceInstallationVerifier {
  inspect(
    installationDirectory: string,
    filesDirectory: string,
    options?: {
      readonly signal?: AbortSignal;
      readonly onProgress?: ProgressReporter;
      readonly timeoutMilliseconds?: number;
    },
  ): Promise<Readonly<Record<string, string>>>;
}

export interface LlamaCppSourceInstallerDependencies {
  readonly paths: AppPaths;
  readonly commandExecutor: LlamaCppCommandExecutor;
  readonly installationStore?: SourceInstallationStore;
  readonly installationVerifier?: SourceInstallationVerifier;
  readonly createBuildPlan?: (
    request: LlamaCppSourceBuildRequest,
    dialect: LlamaCppSourceBuildDialect,
  ) => LlamaCppSourceBuildPlan;
  readonly createCheckoutPlan?: (
    request: LlamaCppSourceBuildRequest,
  ) => LlamaCppSourceCheckoutPlan;
  readonly detectBuildDialect?: (
    sourceDirectory: string,
    signal?: AbortSignal,
  ) => Promise<LlamaCppSourceBuildDialect>;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: NodeJS.Architecture;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

interface SourceProvenance {
  readonly schemaVersion: 1;
  readonly repositoryUrl: string;
  readonly requestedTag: string;
  readonly commitSha: string;
  readonly buildVariant: string;
  readonly buildDialect: LlamaCppSourceBuildDialectName;
  readonly backend: Exclude<RuntimeBackend, "auto">;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
}

const cloneTimeoutMilliseconds = 10 * 60 * 1_000;
const configureTimeoutMilliseconds = 10 * 60 * 1_000;
const defaultBuildTimeoutMilliseconds = 4 * 60 * 60 * 1_000;

export class LlamaCppSourceInstaller {
  private readonly installationStore: SourceInstallationStore;
  private readonly installationVerifier: SourceInstallationVerifier;
  private readonly createBuildPlan: (
    request: LlamaCppSourceBuildRequest,
    dialect: LlamaCppSourceBuildDialect,
  ) => LlamaCppSourceBuildPlan;
  private readonly createCheckoutPlan: (
    request: LlamaCppSourceBuildRequest,
  ) => LlamaCppSourceCheckoutPlan;
  private readonly detectBuildDialect: (
    sourceDirectory: string,
    signal?: AbortSignal,
  ) => Promise<LlamaCppSourceBuildDialect>;
  private readonly platform: NodeJS.Platform;
  private readonly architecture: NodeJS.Architecture;
  private readonly now: () => Date;
  private readonly createId: () => string;

  public constructor(
    private readonly dependencies: LlamaCppSourceInstallerDependencies,
  ) {
    this.installationStore =
      dependencies.installationStore ??
      new RuntimeInstallationStore(dependencies.paths);
    this.platform = dependencies.platform ?? process.platform;
    this.architecture = dependencies.architecture ?? process.arch;
    this.installationVerifier =
      dependencies.installationVerifier ??
      new LlamaCppInstallationVerifier(
        dependencies.commandExecutor,
        this.platform,
      );
    this.createBuildPlan =
      dependencies.createBuildPlan ?? createLlamaCppSourceBuildPlan;
    this.createCheckoutPlan =
      dependencies.createCheckoutPlan ?? createLlamaCppSourceCheckoutPlan;
    this.detectBuildDialect =
      dependencies.detectBuildDialect ?? detectLlamaCppSourceBuildDialect;
    this.now = dependencies.now ?? (() => new Date());
    this.createId = dependencies.createId ?? randomUUID;
  }

  public async install(
    request: LlamaCppSourceInstallRequest,
  ): Promise<InstalledRuntime> {
    const onProgress = request.onProgress ?? silentProgressReporter;
    const buildTimeoutMilliseconds = validatePositiveInteger(
      "buildTimeoutMilliseconds",
      request.buildTimeoutMilliseconds ?? defaultBuildTimeoutMilliseconds,
    );
    request.signal?.throwIfAborted();
    const operationId = validateOperationId(this.createId());
    const workspaceDirectory = resolve(
      this.dependencies.paths.temporaryDirectory,
      `llama.cpp-source-${operationId}`,
    );
    const sourceDirectory = join(workspaceDirectory, "source");
    const buildDirectory = join(workspaceDirectory, "build");
    const buildRequest: LlamaCppSourceBuildRequest = {
      tag: request.tag,
      sourceDirectory,
      buildDirectory,
      platform: this.platform,
      architecture: this.architecture,
      backend: request.backend ?? "auto",
      ...(request.jobs === undefined ? {} : { jobs: request.jobs }),
      ...(request.syclPrecision === undefined
        ? {}
        : { syclPrecision: request.syclPrecision }),
      ...(request.nativeOptimization === undefined
        ? {}
        : { nativeOptimization: request.nativeOptimization }),
      ...(request.cmakeDefinitions === undefined
        ? {}
        : { cmakeDefinitions: request.cmakeDefinitions }),
      ...(request.gitExecutable === undefined
        ? {}
        : { gitExecutable: request.gitExecutable }),
      ...(request.cmakeExecutable === undefined
        ? {}
        : { cmakeExecutable: request.cmakeExecutable }),
    };
    const checkoutPlan = this.createCheckoutPlan(buildRequest);
    const variant = createSourceVariant(request, checkoutPlan.resolvedBackend, {
      platform: this.platform,
      architecture: this.architecture,
    });
    const target: RuntimeInstallTarget = {
      runtime: "llama.cpp",
      version: request.tag,
      backend: checkoutPlan.resolvedBackend,
      variant,
      platform: this.platform,
      architecture: this.architecture,
    };
    const installDirectory =
      this.installationStore.getInstallationDirectory(target);
    const stagingDirectory = `${installDirectory}.staging-${operationId}`;
    const filesDirectory = join(stagingDirectory, "files");
    const lockPath = `${installDirectory}.install.lock`;

    onProgress({
      stage: "resolve",
      message: `Preparing llama.cpp ${request.tag} source build for ${this.platform}/${this.architecture}.`,
    });
    await ensureAppPaths(this.dependencies.paths);
    await mkdir(dirname(installDirectory), { recursive: true });
    const lock = await FileLock.acquire(lockPath);

    try {
      const existing = await this.installationStore.readInstallation(
        installDirectory,
      );
      if (existing !== undefined && request.reinstall !== true) {
        assertMatchesTarget(existing, target);
        await this.installationStore.select(existing);
        return existing;
      }
      if (
        existing === undefined &&
        (await pathExists(installDirectory)) &&
        request.reinstall !== true
      ) {
        throw new AlriError(
          `Installation directory exists without a valid manifest: ${installDirectory}`,
          {
            code: "runtimeInstallFailed",
            hint: "Inspect the directory, then retry with reinstall enabled.",
          },
        );
      }

      try {
        await rm(stagingDirectory, { recursive: true, force: true });
        await rm(workspaceDirectory, { recursive: true, force: true });
        await mkdir(stagingDirectory, { recursive: true });
        await mkdir(workspaceDirectory, { recursive: true });

        onProgress({
          stage: "resolve",
          message: `Cloning llama.cpp tag ${request.tag}.`,
        });
        await this.runChecked(
          "llama.cpp clone",
          checkoutPlan.cloneCommand,
          request.signal,
          cloneTimeoutMilliseconds,
        );

        onProgress({
          stage: "resolve",
          message: `Recording llama.cpp tag ${request.tag} commit.`,
        });
        const revision = await this.runChecked(
          "llama.cpp revision lookup",
          checkoutPlan.revisionCommand,
          request.signal,
          30_000,
        );
        const commitSha = parseCommitSha(revision.stdout);
        const tagRevision = await this.runChecked(
          "llama.cpp exact tag verification",
          checkoutPlan.tagRevisionCommand,
          request.signal,
          30_000,
        );
        const tagCommitSha = parseCommitSha(tagRevision.stdout);
        if (tagCommitSha !== commitSha) {
          throw new AlriError(
            `Requested llama.cpp tag ${request.tag} resolves to ${tagCommitSha}, but the clone checked out ${commitSha}.`,
            {
              code: "runtimeInstallFailed",
              hint: "Refuse the checkout and retry after confirming the official tag.",
            },
          );
        }

        request.signal?.throwIfAborted();
        onProgress({
          stage: "resolve",
          message: `Detecting llama.cpp ${request.tag} source build dialect.`,
        });
        const dialect = await this.detectBuildDialect(
          sourceDirectory,
          request.signal,
        );
        request.signal?.throwIfAborted();
        const buildPlan = this.createBuildPlan(buildRequest, dialect);
        if (buildPlan.resolvedBackend !== checkoutPlan.resolvedBackend) {
          throw new AlriError(
            "Detected llama.cpp build plan changed the resolved backend after checkout.",
            {
              code: "stateInvalid",
              hint: "Inspect the source planner integration before retrying.",
            },
          );
        }

        onProgress({
          stage: "resolve",
          message: `Configuring llama.cpp ${request.tag} (${buildPlan.resolvedBackend}).`,
        });
        await this.runChecked(
          "llama.cpp CMake configure",
          buildPlan.configureCommand,
          request.signal,
          configureTimeoutMilliseconds,
        );

        onProgress({
          stage: "resolve",
          message: `Building llama.cpp ${request.tag} (${buildPlan.resolvedBackend}).`,
        });
        await this.runChecked(
          "llama.cpp CMake build",
          buildPlan.buildCommand,
          request.signal,
          buildTimeoutMilliseconds,
        );
        request.signal?.throwIfAborted();
        await assertBuildOutputExists(buildPlan.binarySearchDirectories);
        await cp(join(buildDirectory, "bin"), filesDirectory, {
          recursive: true,
          force: false,
          errorOnExist: true,
          preserveTimestamps: true,
        });
        await rm(workspaceDirectory, { recursive: true, force: true });

        const executables = await this.installationVerifier.inspect(
          stagingDirectory,
          filesDirectory,
          {
            ...(request.signal === undefined
              ? {}
              : { signal: request.signal }),
            onProgress,
          },
        );
        const provenance = createProvenance(
          request.tag,
          commitSha,
          variant,
          dialect.name,
          buildPlan.resolvedBackend,
          this.platform,
          this.architecture,
        );
        const sourceAsset = await writeSourceProvenance(
          stagingDirectory,
          provenance,
        );
        const manifest: RuntimeInstallManifest = {
          schemaVersion: 1,
          installId: `llama.cpp@${request.tag}/${this.platform}-${this.architecture}-${buildPlan.resolvedBackend}-${variant}-${commitSha.slice(0, 12)}`,
          ...target,
          executables,
          capabilities: Object.keys(executables).sort(),
          assets: [sourceAsset],
          installedAt: this.now().toISOString(),
          alriVersion: packageVersion,
        };
        await writeFile(
          join(stagingDirectory, "manifest.json"),
          `${JSON.stringify(manifest, null, 2)}\n`,
          { encoding: "utf8", mode: 0o600 },
        );
        request.signal?.throwIfAborted();

        onProgress({
          stage: "activate",
          message: `Activating llama.cpp ${request.tag} source build.`,
        });
        return await activateInstallation(
          stagingDirectory,
          installDirectory,
          operationId,
          request.reinstall === true,
          this.installationStore,
        );
      } finally {
        await rm(stagingDirectory, { recursive: true, force: true });
        await rm(workspaceDirectory, { recursive: true, force: true });
      }
    } finally {
      await lock.release();
    }
  }

  private async runChecked(
    description: string,
    command: CommandSpec,
    signal: AbortSignal | undefined,
    timeoutMilliseconds: number,
  ): Promise<CommandResult> {
    signal?.throwIfAborted();
    const options: LlamaCppCommandRunOptions = {
      ...(signal === undefined ? {} : { signal }),
      timeoutMilliseconds,
      maxOutputBytes: 1024 * 1024,
    };
    let result: CommandResult;
    try {
      result = await this.dependencies.commandExecutor.run(command, options);
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason ?? error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new AlriError(`${description} failed: ${detail}`, {
        code: "runtimeInstallFailed",
        cause: error,
        hint:
          error instanceof AlriError && error.hint !== undefined
            ? error.hint
            : "Check that Git, CMake, a C/C++ toolchain, and backend SDKs are installed.",
      });
    }
    signal?.throwIfAborted();
    if (result.exitCode !== 0) {
      throw new AlriError(
        `${description} failed with ${describeExit(result)}.`,
        {
          code: "runtimeInstallFailed",
          hint:
            diagnosticOutput(result) ||
            "Check that Git, CMake, a C/C++ toolchain, and backend SDKs are installed.",
        },
      );
    }

    return result;
  }
}

function createSourceVariant(
  request: LlamaCppSourceInstallRequest,
  backend: Exclude<RuntimeBackend, "auto">,
  target: {
    readonly platform: NodeJS.Platform;
    readonly architecture: NodeJS.Architecture;
  },
): string {
  const definitions = Object.entries(request.cmakeDefinitions ?? {}).sort(
    ([left], [right]) => left.localeCompare(right, "en"),
  );
  const identity = JSON.stringify({
    schemaVersion: 1,
    platform: target.platform,
    architecture: target.architecture,
    backend,
    nativeOptimization: request.nativeOptimization ?? false,
    syclPrecision: backend === "sycl" ? request.syclPrecision ?? "fp32" : null,
    cmakeDefinitions: definitions,
  });
  return `source-${createHash("sha256").update(identity).digest("hex").slice(0, 12)}`;
}

function createProvenance(
  requestedTag: string,
  commitSha: string,
  buildVariant: string,
  buildDialect: LlamaCppSourceBuildDialectName,
  backend: Exclude<RuntimeBackend, "auto">,
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): SourceProvenance {
  return {
    schemaVersion: 1,
    repositoryUrl: llamaCppRepositoryUrl,
    requestedTag,
    commitSha,
    buildVariant,
    buildDialect,
    backend,
    platform,
    architecture,
  };
}

async function writeSourceProvenance(
  stagingDirectory: string,
  provenance: SourceProvenance,
): Promise<InstalledAsset> {
  const contents = `${JSON.stringify(provenance, null, 2)}\n`;
  await writeFile(join(stagingDirectory, "source.json"), contents, {
    encoding: "utf8",
    mode: 0o600,
  });
  return {
    name: "source.json",
    sourceUrl: `https://github.com/ggml-org/llama.cpp/commit/${provenance.commitSha}`,
    byteLength: Buffer.byteLength(contents),
    sha256: createHash("sha256").update(contents).digest("hex"),
    integrityTrust: "recordedOnly",
  };
}

async function assertBuildOutputExists(
  directories: readonly string[],
): Promise<void> {
  for (const directory of directories) {
    try {
      if ((await stat(directory)).isDirectory()) {
        return;
      }
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") {
        throw error;
      }
    }
  }
  throw new AlriError("llama.cpp build completed without a binary directory.", {
    code: "runtimeInstallFailed",
    hint: "Inspect the CMake output; the upstream output layout may have changed.",
  });
}

async function activateInstallation(
  stagingDirectory: string,
  installDirectory: string,
  operationId: string,
  reinstall: boolean,
  installationStore: SourceInstallationStore,
): Promise<InstalledRuntime> {
  const destinationExists = await pathExists(installDirectory);
  if (destinationExists && !reinstall) {
    throw new AlriError(`Runtime is already installed at ${installDirectory}.`, {
      code: "runtimeInstallFailed",
    });
  }
  const backupDirectory = `${installDirectory}.backup-${operationId}`;
  if (await pathExists(backupDirectory)) {
    throw new AlriError(`Activation backup already exists: ${backupDirectory}.`, {
      code: "stateInvalid",
      hint: "Inspect the backup before retrying the installation.",
    });
  }
  if (destinationExists) {
    await rename(installDirectory, backupDirectory);
  }

  let activated = false;
  let installed: InstalledRuntime;
  try {
    await rename(stagingDirectory, installDirectory);
    activated = true;
    const activatedInstallation = await installationStore.readInstallation(
      installDirectory,
    );
    if (activatedInstallation === undefined) {
      throw new AlriError("Installed llama.cpp manifest is missing.", {
        code: "runtimeInstallFailed",
      });
    }
    await installationStore.select(activatedInstallation);
    installed = activatedInstallation;
  } catch (error) {
    try {
      if (activated && (await pathExists(installDirectory))) {
        await rm(installDirectory, { recursive: true, force: true });
      }
      if (destinationExists && (await pathExists(backupDirectory))) {
        await rename(backupDirectory, installDirectory);
      }
    } catch (rollbackError) {
      throw new AlriError(
        `Unable to roll back failed llama.cpp activation at ${installDirectory}.`,
        {
          code: "stateInvalid",
          cause: new AggregateError([error, rollbackError]),
          hint: `Inspect ${installDirectory} and ${backupDirectory} before retrying.`,
        },
      );
    }
    throw error;
  }

  await rm(backupDirectory, { recursive: true, force: true });
  return installed;
}

function parseCommitSha(stdout: string): string {
  const commitSha = stdout.trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(commitSha)) {
    throw new AlriError(
      `Git returned an invalid llama.cpp commit SHA: ${commitSha || "empty output"}.`,
      {
        code: "runtimeInstallFailed",
        hint: "Confirm that the requested tag resolves in the official repository.",
      },
    );
  }
  return commitSha;
}

function assertMatchesTarget(
  installation: InstalledRuntime,
  target: RuntimeInstallTarget,
): void {
  const manifest = installation.manifest;
  if (
    manifest.runtime !== target.runtime ||
    manifest.version !== target.version ||
    manifest.backend !== target.backend ||
    manifest.variant !== target.variant ||
    manifest.platform !== target.platform ||
    manifest.architecture !== target.architecture
  ) {
    throw new AlriError(
      `Installation manifest does not match its source build directory: ${installation.directory}.`,
      {
        code: "stateInvalid",
        hint: "Inspect or remove the mismatched installation before retrying.",
      },
    );
  }
}

function describeExit(result: CommandResult): string {
  if (result.exitCode !== null) {
    return `exit code ${result.exitCode}`;
  }
  return `signal ${result.signal ?? "unknown"}`;
}

function diagnosticOutput(result: CommandResult): string {
  return (result.stderr.trim() || result.stdout.trim()).slice(-2_000);
}

function validatePositiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new AlriError(`${name} must be a positive integer.`, {
      code: "invalidArguments",
      exitCode: 2,
    });
  }
  return value;
}

function validateOperationId(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/u.test(value)) {
    throw new AlriError("Generated source build operation ID is unsafe.", {
      code: "unexpected",
    });
  }
  return value;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
