import { chmod, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";

import { AlriError } from "../../domain/errors.js";
import type { CommandResult, CommandSpec } from "../../domain/process.js";
import {
  silentProgressReporter,
  type ProgressReporter,
} from "../../domain/progress.js";

export interface LlamaCppCommandRunOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMilliseconds?: number;
  readonly maxOutputBytes?: number;
}

export interface LlamaCppCommandExecutor {
  run(
    command: CommandSpec,
    options?: LlamaCppCommandRunOptions,
  ): Promise<CommandResult>;
}

export interface LlamaCppInstallationVerifierOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: ProgressReporter;
  readonly timeoutMilliseconds?: number;
}

export class LlamaCppInstallationVerifier {
  private readonly platform: NodeJS.Platform;

  public constructor(
    private readonly commandExecutor: LlamaCppCommandExecutor,
    platform: NodeJS.Platform = process.platform,
  ) {
    this.platform = platform;
  }

  public async inspect(
    installationDirectory: string,
    filesDirectory: string,
    options: LlamaCppInstallationVerifierOptions = {},
  ): Promise<Readonly<Record<string, string>>> {
    options.signal?.throwIfAborted();
    const executables = await discoverLlamaExecutables(
      installationDirectory,
      filesDirectory,
      this.platform,
      options.signal,
    );
    const relativeExecutable = executables.llama ?? executables.server;
    if (relativeExecutable === undefined) {
      throw new AlriError(
        "The llama.cpp installation does not contain llama or llama-server.",
        {
          code: "runtimeInstallFailed",
          hint: "The upstream artifact or source build may have changed layout.",
        },
      );
    }

    options.signal?.throwIfAborted();
    const executablePath = join(
      installationDirectory,
      ...relativeExecutable.split("/"),
    );
    const onProgress = options.onProgress ?? silentProgressReporter;
    onProgress({
      stage: "verify",
      message: `Verifying ${basename(executablePath)}.`,
    });
    const runOptions: LlamaCppCommandRunOptions = {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      timeoutMilliseconds: options.timeoutMilliseconds ?? 30_000,
    };
    const result = await this.commandExecutor.run(
      {
        executablePath,
        arguments: ["--version"],
        workingDirectory: dirname(executablePath),
      },
      runOptions,
    );
    options.signal?.throwIfAborted();
    if (result.exitCode !== 0) {
      throw new AlriError(
        `${basename(executablePath)} --version exited with ${describeExit(result)}.`,
        {
          code: "runtimeInstallFailed",
          hint:
            diagnosticOutput(result) ||
            "Check platform, compiler, and accelerator compatibility.",
        },
      );
    }

    return executables;
  }
}

async function discoverLlamaExecutables(
  installationDirectory: string,
  filesDirectory: string,
  platform: NodeJS.Platform,
  signal: AbortSignal | undefined,
): Promise<Readonly<Record<string, string>>> {
  const candidates = await walkFiles(filesDirectory, signal);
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
      const depthDifference =
        left.split(/[\\/]/u).length - right.split(/[\\/]/u).length;
      return depthDifference || left.localeCompare(right, "en");
    });
  const executables: Record<string, string> = {};

  for (const filePath of matches) {
    signal?.throwIfAborted();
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

async function walkFiles(
  directory: string,
  signal: AbortSignal | undefined,
): Promise<readonly string[]> {
  signal?.throwIfAborted();
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    signal?.throwIfAborted();
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(entryPath, signal)));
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

function describeExit(result: CommandResult): string {
  if (result.exitCode !== null) {
    return `exit code ${result.exitCode}`;
  }
  return `signal ${result.signal ?? "unknown"}`;
}

function diagnosticOutput(result: CommandResult): string {
  return (result.stderr.trim() || result.stdout.trim()).slice(-2_000);
}
