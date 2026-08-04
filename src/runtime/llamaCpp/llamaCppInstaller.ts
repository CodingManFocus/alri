import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";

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
import type {
  DownloadFileOptions,
  DownloadResult,
} from "../../infrastructure/http/index.js";
import type { InstalledRuntime } from "../../infrastructure/runtimeInstallationStore.js";
import { RuntimeInstallationStore } from "../../infrastructure/runtimeInstallationStore.js";
import { packageVersion } from "../../version.js";
import { resolveLlamaCppArtifacts } from "./llamaCppArtifactResolver.js";
import type {
  LlamaCppArtifactResolution,
  LlamaCppArtifactTarget,
  LlamaCppRelease,
  LlamaCppReleaseAsset,
} from "./llamaCppTypes.js";

export interface LlamaCppInstallRequest {
  readonly version?: string;
  readonly backend?: RuntimeBackend;
  readonly cudaVersion?: string;
  readonly syclPrecision?: "fp32" | "fp16";
  readonly reinstall?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: ProgressReporter;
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

interface CommandExecutor {
  run(command: CommandSpec): Promise<CommandResult>;
}

export interface LlamaCppInstallerDependencies {
  readonly paths: AppPaths;
  readonly releaseSource: ReleaseSource;
  readonly downloader: FileDownloader;
  readonly commandExecutor: CommandExecutor;
  readonly extractArchive: (
    archivePath: string,
    destinationDirectory: string,
  ) => Promise<void>;
  readonly installationStore?: RuntimeInstallationStore;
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
        const assets = [
          artifactResolution.primaryArtifact,
          ...artifactResolution.sidecarArtifacts,
        ];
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
        const executables = await discoverLlamaExecutables(
          stagingDirectory,
          filesDirectory,
          this.platform,
        );
        await this.verifyInstallation(
          stagingDirectory,
          executables,
          onProgress,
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
        await replaceDirectoryAtomically(
          stagingDirectory,
          installDirectory,
          request.reinstall === true,
          operationId,
        );
        const installed = await this.installationStore.readInstallation(
          installDirectory,
        );
        if (installed === undefined) {
          throw new AlriError("Installed llama.cpp manifest is missing.", {
            code: "runtimeInstallFailed",
          });
        }
        await this.installationStore.select(installed);
        return installed;
      } finally {
        await rm(stagingDirectory, { recursive: true, force: true });
      }
    } finally {
      await lock.release();
    }
  }

  private async downloadAndExtract(
    asset: LlamaCppReleaseAsset,
    archivePath: string,
    filesDirectory: string,
    onProgress: ProgressReporter,
    signal: AbortSignal | undefined,
  ): Promise<InstalledAsset> {
    onProgress({ stage: "download", message: `Downloading ${asset.name}.` });
    const expectedSha256 = asset.digest?.replace(/^sha256:/u, "");
    const downloadOptions: DownloadFileOptions = {
      expectedSize: asset.size,
      ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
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
      integrityTrust:
        expectedSha256 === undefined ? "recordedOnly" : "upstreamVerified",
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

  private async verifyInstallation(
    installationDirectory: string,
    executables: Readonly<Record<string, string>>,
    onProgress: ProgressReporter,
  ): Promise<void> {
    const relativeExecutable = executables.llama ?? executables.server;
    if (relativeExecutable === undefined) {
      throw new AlriError(
        "The llama.cpp archive does not contain llama or llama-server.",
        {
          code: "runtimeInstallFailed",
          hint: "The upstream release artifact may have changed layout.",
        },
      );
    }

    const executablePath = join(
      installationDirectory,
      ...relativeExecutable.split("/"),
    );
    onProgress({ stage: "verify", message: `Verifying ${basename(executablePath)}.` });
    const result = await this.dependencies.commandExecutor.run({
      executablePath,
      arguments: ["--version"],
      workingDirectory: dirname(executablePath),
    });
    if (result.exitCode !== 0) {
      throw new AlriError(
        `${basename(executablePath)} --version exited with code ${result.exitCode ?? "unknown"}.`,
        {
          code: "runtimeInstallFailed",
          hint: result.stderr.trim() || "Check platform and accelerator compatibility.",
        },
      );
    }
  }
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

async function discoverLlamaExecutables(
  installationDirectory: string,
  filesDirectory: string,
  platform: NodeJS.Platform,
): Promise<Readonly<Record<string, string>>> {
  const candidates = await walkFiles(filesDirectory);
  const executableSuffix = platform === "win32" ? ".exe" : "";
  const matches = candidates
    .filter((filePath) => {
      const name = basename(filePath).toLowerCase();
      return (
        name === `llama${executableSuffix}` ||
        (name.startsWith("llama-") && name.endsWith(executableSuffix))
      );
    })
    .sort((left, right) => {
      const depthDifference = left.split(/[\\/]/u).length - right.split(/[\\/]/u).length;
      return depthDifference || left.localeCompare(right, "en");
    });
  const executables: Record<string, string> = {};

  for (const filePath of matches) {
    const fileName = basename(filePath).replace(/\.exe$/iu, "");
    const key = fileName === "llama" ? "llama" : fileName.slice("llama-".length);
    if (executables[key] !== undefined) {
      continue;
    }
    if (platform !== "win32") {
      const fileStats = await stat(filePath);
      await chmod(filePath, fileStats.mode | 0o111);
    }
    executables[key] = relative(installationDirectory, filePath)
      .split(/[\\/]/u)
      .join("/");
  }

  return executables;
}

async function walkFiles(directory: string): Promise<readonly string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(entryPath)));
    } else if (entry.isFile()) {
      files.push(entryPath);
    } else if (entry.isSymbolicLink()) {
      const targetStats = await stat(entryPath);
      if (targetStats.isFile()) {
        files.push(entryPath);
      }
    }
  }
  return files;
}

async function replaceDirectoryAtomically(
  stagingDirectory: string,
  installDirectory: string,
  reinstall: boolean,
  operationId: string,
): Promise<void> {
  const destinationExists = await pathExists(installDirectory);
  if (destinationExists && !reinstall) {
    throw new AlriError(`Runtime is already installed at ${installDirectory}.`, {
      code: "runtimeInstallFailed",
    });
  }

  const backupDirectory = `${installDirectory}.backup-${operationId}`;
  if (destinationExists) {
    await rename(installDirectory, backupDirectory);
  }

  try {
    await rename(stagingDirectory, installDirectory);
  } catch (error) {
    if (destinationExists && !(await pathExists(installDirectory))) {
      await rename(backupDirectory, installDirectory);
    }
    throw error;
  }

  await rm(backupDirectory, { recursive: true, force: true });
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
