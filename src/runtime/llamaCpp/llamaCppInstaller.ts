import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import { AlriError } from "../../domain/errors.js";
import type {
  InstalledAsset,
  RuntimeInstallManifest,
  RuntimeInstallTarget,
} from "../../domain/installation.js";
import {
  silentProgressReporter,
  type ProgressReporter,
} from "../../domain/progress.js";
import type { RuntimeBackend } from "../../domain/runtime.js";
import type { AppPaths } from "../../infrastructure/appPaths.js";
import { ensureAppPaths } from "../../infrastructure/appPaths.js";
import { FileLock } from "../../infrastructure/fileLock.js";
import type {
  DownloadFileOptions,
  DownloadResult,
} from "../../infrastructure/http/index.js";
import type { InstalledRuntime } from "../../infrastructure/runtimeInstallationStore.js";
import { RuntimeInstallationStore } from "../../infrastructure/runtimeInstallationStore.js";
import { packageVersion } from "../../version.js";
import { resolveLlamaCppArtifacts } from "./llamaCppArtifactResolver.js";
import {
  LlamaCppInstallationVerifier,
  type LlamaCppCommandExecutor,
} from "./llamaCppInstallationVerifier.js";
import type {
  LlamaCppArtifactResolution,
  LlamaCppArtifactTarget,
  LlamaCppRelease,
  LlamaCppReleaseAsset,
} from "./llamaCppTypes.js";

interface VerifiedLlamaCppReleaseAsset extends LlamaCppReleaseAsset {
  readonly digest: string;
}

export interface LlamaCppInstallRequest {
  readonly version?: string;
  readonly backend?: RuntimeBackend;
  readonly cudaVersion?: string;
  readonly syclPrecision?: "fp32" | "fp16";
  readonly reinstall?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: ProgressReporter;
}

export interface LlamaCppExistingInstallationVerificationRequest {
  readonly signal?: AbortSignal;
}

interface ReleaseSource {
  getRelease(version?: string, signal?: AbortSignal): Promise<LlamaCppRelease>;
}

interface FileDownloader {
  downloadFile(
    input: string | URL,
    filePath: string,
    options?: DownloadFileOptions,
  ): Promise<DownloadResult>;
}

export interface LlamaCppInstallerDependencies {
  readonly paths: AppPaths;
  readonly releaseSource: ReleaseSource;
  readonly downloader: FileDownloader;
  readonly commandExecutor: LlamaCppCommandExecutor;
  readonly extractArchive: (
    archivePath: string,
    destinationDirectory: string,
  ) => Promise<void>;
  readonly installationStore?: RuntimeInstallationStore;
  readonly installationVerifier?: LlamaCppInstallationVerifier;
  readonly resolveArtifacts?: (
    release: LlamaCppRelease,
    target: LlamaCppArtifactTarget,
  ) => LlamaCppArtifactResolution;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: NodeJS.Architecture;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

export class LlamaCppInstaller {
  private readonly installationStore: RuntimeInstallationStore;
  private readonly resolveArtifacts: (
    release: LlamaCppRelease,
    target: LlamaCppArtifactTarget,
  ) => LlamaCppArtifactResolution;
  private readonly platform: NodeJS.Platform;
  private readonly architecture: NodeJS.Architecture;
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly installationVerifier: LlamaCppInstallationVerifier;

  public constructor(private readonly dependencies: LlamaCppInstallerDependencies) {
    this.installationStore =
      dependencies.installationStore ??
      new RuntimeInstallationStore(dependencies.paths);
    this.resolveArtifacts =
      dependencies.resolveArtifacts ?? resolveLlamaCppArtifacts;
    this.platform = dependencies.platform ?? process.platform;
    this.architecture = dependencies.architecture ?? process.arch;
    this.now = dependencies.now ?? (() => new Date());
    this.createId = dependencies.createId ?? randomUUID;
    this.installationVerifier =
      dependencies.installationVerifier ??
      new LlamaCppInstallationVerifier(
        dependencies.commandExecutor,
        this.platform,
      );
  }

  public async install(
    request: LlamaCppInstallRequest = {},
  ): Promise<InstalledRuntime> {
    const onProgress = request.onProgress ?? silentProgressReporter;
    const requestedVersion = request.version?.trim() || "latest";
    const requestedBackend = request.backend ?? "auto";
    throwIfAborted(request.signal);

    if (requestedVersion !== "latest" && request.reinstall !== true) {
      const existing = await this.findExistingExactInstall(
        requestedVersion,
        requestedBackend,
        request,
      );
      if (existing !== undefined) {
        await this.verifyExistingInstallation(existing, request);
        await this.installationStore.select(existing);
        return existing;
      }
    }

    onProgress({
      stage: "resolve",
      message: `Resolving llama.cpp ${requestedVersion} for ${this.platform}/${this.architecture}.`,
    });
    const release = await this.dependencies.releaseSource.getRelease(
      requestedVersion,
      request.signal,
    );
    if (release.isDraft || release.isPrerelease) {
      throw new AlriError(`Refusing non-stable llama.cpp release ${release.tag}.`, {
        code: "runtimeInstallFailed",
        hint: "Install a published, non-prerelease tag.",
      });
    }

    const artifactTarget = createArtifactTarget(
      this.platform,
      this.architecture,
      requestedBackend,
      request,
    );
    const artifactResolution = this.resolveArtifacts(release, artifactTarget);
    const assets = requireVerifiedReleaseAssets(release, artifactResolution);
    const variant = resolveArtifactVariant(artifactTarget, artifactResolution);
    const installTarget: RuntimeInstallTarget = {
      runtime: "llama.cpp",
      version: release.tag,
      backend: artifactResolution.resolvedBackend,
      platform: this.platform,
      architecture: this.architecture,
      ...(variant === undefined ? {} : { variant }),
    };
    const installDirectory =
      this.installationStore.getInstallationDirectory(installTarget);
    const parentDirectory = dirname(installDirectory);
    const lockPath = `${installDirectory}.install.lock`;
    await ensureAppPaths(this.dependencies.paths);
    await mkdir(parentDirectory, { recursive: true });
    const lock = await FileLock.acquire(lockPath);

    try {
      const existing = await this.installationStore.readInstallation(
        installDirectory,
      );
      if (existing !== undefined && request.reinstall !== true) {
        await this.verifyExistingInstallation(existing, request);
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
            hint: "Inspect the directory, then retry with --reinstall to replace it.",
          },
        );
      }

      const operationId = this.createId();
      const stagingDirectory = `${installDirectory}.staging-${operationId}`;
      const filesDirectory = join(stagingDirectory, "files");
      const downloadsDirectory = join(stagingDirectory, "downloads");
      await rm(stagingDirectory, { recursive: true, force: true });
      await mkdir(filesDirectory, { recursive: true });
      await mkdir(downloadsDirectory, { recursive: true });

      try {
        const installedAssets: InstalledAsset[] = [];
        for (const asset of assets) {
          throwIfAborted(request.signal);
          const archivePath = join(downloadsDirectory, asset.name);
          installedAssets.push(
            await this.downloadAndExtract(
              asset,
              archivePath,
              filesDirectory,
              onProgress,
              request.signal,
            ),
          );
        }

        await rm(downloadsDirectory, { recursive: true, force: true });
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

        const manifest: RuntimeInstallManifest = {
          schemaVersion: 1,
          installId: `llama.cpp@${release.tag}/${this.platform}-${this.architecture}-${artifactResolution.resolvedBackend}${variant === undefined ? "" : `-${variant}`}`,
          ...installTarget,
          executables,
          capabilities: Object.keys(executables).sort(),
          assets: installedAssets,
          installedAt: this.now().toISOString(),
          alriVersion: packageVersion,
        };
        await writeFile(
          join(stagingDirectory, "manifest.json"),
          `${JSON.stringify(manifest, null, 2)}\n`,
          { encoding: "utf8", mode: 0o600 },
        );

        onProgress({
          stage: "activate",
          message: `Activating llama.cpp ${release.tag}.`,
        });
        return await activateInstallation(
          stagingDirectory,
          installDirectory,
          request.reinstall === true,
          operationId,
          this.installationStore,
        );
      } finally {
        await rm(stagingDirectory, { recursive: true, force: true });
      }
    } finally {
      await lock.release();
    }
  }

  public async verifyExistingInstallation(
    installation: InstalledRuntime,
    request: LlamaCppExistingInstallationVerificationRequest = {},
  ): Promise<void> {
    request.signal?.throwIfAborted();
    const manifest = installation.manifest;
    if (
      manifest.runtime !== "llama.cpp" ||
      manifest.platform !== this.platform ||
      manifest.architecture !== this.architecture
    ) {
      throw invalidExistingInstallation(
        installation,
        `expected llama.cpp for ${this.platform}/${this.architecture}`,
      );
    }

    const executableKey =
      manifest.executables.llama === undefined ? "server" : "llama";
    const declaredExecutable = manifest.executables[executableKey];
    if (declaredExecutable === undefined) {
      throw invalidExistingInstallation(
        installation,
        "the manifest declares neither llama nor llama-server",
      );
    }

    let discoveredExecutables: Readonly<Record<string, string>>;
    try {
      discoveredExecutables = await this.installationVerifier.inspect(
        installation.directory,
        join(installation.directory, "files"),
        request.signal === undefined ? {} : { signal: request.signal },
      );
    } catch (error) {
      request.signal?.throwIfAborted();
      throw new AlriError(
        `Existing llama.cpp installation failed verification: ${installation.directory}`,
        {
          code: "stateInvalid",
          cause: error,
          hint: "Retry with reinstall enabled to replace the managed installation.",
        },
      );
    }

    if (discoveredExecutables[executableKey] !== declaredExecutable) {
      throw invalidExistingInstallation(
        installation,
        `the declared ${executableKey} executable is missing or has moved`,
      );
    }
  }

  private async downloadAndExtract(
    asset: VerifiedLlamaCppReleaseAsset,
    archivePath: string,
    filesDirectory: string,
    onProgress: ProgressReporter,
    signal: AbortSignal | undefined,
  ): Promise<InstalledAsset> {
    onProgress({ stage: "download", message: `Downloading ${asset.name}.` });
    const expectedSha256 = asset.digest.slice("sha256:".length);
    const downloadOptions: DownloadFileOptions = {
      expectedSize: asset.size,
      expectedSha256,
      ...(signal === undefined ? {} : { signal }),
      onProgress: (progress) => {
        onProgress({
          stage: "download",
          message: `Downloading ${asset.name}.`,
          completedBytes: progress.downloadedBytes,
          ...(progress.totalBytes === undefined
            ? {}
            : { totalBytes: progress.totalBytes }),
        });
      },
    };
    const result = await this.dependencies.downloader.downloadFile(
      asset.url,
      archivePath,
      downloadOptions,
    );
    onProgress({ stage: "extract", message: `Extracting ${asset.name}.` });
    await this.dependencies.extractArchive(archivePath, filesDirectory);

    return {
      name: asset.name,
      sourceUrl: asset.url,
      byteLength: result.size,
      sha256: result.sha256,
      integrityTrust: "upstreamVerified",
    };
  }

  private async findExistingExactInstall(
    version: string,
    backend: RuntimeBackend,
    request: LlamaCppInstallRequest,
  ): Promise<InstalledRuntime | undefined> {
    const resolvedBackend =
      backend === "auto"
        ? this.platform === "darwin" && this.architecture === "arm64"
          ? "metal"
          : "cpu"
        : backend;
    const requestedVariant =
      resolvedBackend === "cuda"
        ? request.cudaVersion
      : resolvedBackend === "sycl" && this.platform === "linux"
        ? request.syclPrecision ?? "fp32"
        : undefined;
    if (resolvedBackend === "cuda" && requestedVariant === undefined) {
      return undefined;
    }

    const installations = await this.installationStore.list("llama.cpp");
    return installations.find(
      (installation) =>
        installation.manifest.version === version &&
        installation.manifest.platform === this.platform &&
        installation.manifest.architecture === this.architecture &&
        installation.manifest.backend === resolvedBackend &&
        installation.manifest.variant === requestedVariant,
    );
  }

}

function invalidExistingInstallation(
  installation: InstalledRuntime,
  reason: string,
): AlriError {
  return new AlriError(
    `Invalid existing llama.cpp installation at ${installation.directory}: ${reason}.`,
    {
      code: "stateInvalid",
      hint: "Retry with reinstall enabled to replace the managed installation.",
    },
  );
}

function requireVerifiedReleaseAssets(
  release: LlamaCppRelease,
  resolution: LlamaCppArtifactResolution,
): readonly VerifiedLlamaCppReleaseAsset[] {
  const assets = [
    resolution.primaryArtifact,
    ...resolution.sidecarArtifacts,
  ];
  return assets.map((asset) => {
    if (
      typeof asset.digest !== "string" ||
      !/^sha256:[a-fA-F0-9]{64}$/u.test(asset.digest)
    ) {
      throw new AlriError(
        `Refusing llama.cpp release ${release.tag} asset ${asset.name}: the selected GitHub asset does not have a valid SHA-256 digest.`,
        {
          code: "integrityMismatch",
          hint: "Use an official release that publishes SHA-256 digests for every selected asset, or install llama.cpp from source.",
        },
      );
    }
    return { ...asset, digest: asset.digest };
  });
}

function createArtifactTarget(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  backend: RuntimeBackend,
  request: LlamaCppInstallRequest,
): LlamaCppArtifactTarget {
  return {
    platform,
    architecture,
    backend,
    ...(request.cudaVersion === undefined
      ? {}
      : { cudaVersion: request.cudaVersion }),
    ...(request.syclPrecision === undefined
      ? {}
      : { syclPrecision: request.syclPrecision }),
  };
}

function resolveArtifactVariant(
  target: LlamaCppArtifactTarget,
  resolution: LlamaCppArtifactResolution,
): string | undefined {
  if (resolution.resolvedBackend === "cuda") {
    const match = /-cuda-([0-9]+(?:\.[0-9]+)*)-/u.exec(
      resolution.primaryArtifact.name,
    );
    return match?.[1];
  }
  if (resolution.resolvedBackend === "sycl" && target.platform === "linux") {
    return target.syclPrecision ?? "fp32";
  }
  return undefined;
}

async function activateInstallation(
  stagingDirectory: string,
  installDirectory: string,
  reinstall: boolean,
  operationId: string,
  installationStore: RuntimeInstallationStore,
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
          cause: new AggregateError(
            [error, rollbackError],
            "llama.cpp activation and rollback failed",
          ),
          hint: `Inspect ${installDirectory} and ${backupDirectory} before retrying.`,
        },
      );
    }
    throw error;
  }

  await rm(backupDirectory, { recursive: true, force: true });
  return installed;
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

function throwIfAborted(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted();
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
