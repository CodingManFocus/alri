import { isAbsolute, resolve } from "node:path";

import { AlriError } from "../../domain/errors.js";
import {
  rethrowIfPythonRuntimeCancelled,
  throwIfPythonRuntimeCancelled,
} from "./pythonRuntimeCancellation.js";
import type {
  PythonExecutableInfo,
  PythonRuntimeCommandExecutor,
  ShellFreeCommandSpec,
} from "./pythonRuntimeTypes.js";

const pythonProbeScript = [
  "import importlib.util, json, os, platform, sys",
  "libc_name, libc_version = platform.libc_ver()",
  "print(json.dumps({'executable': os.path.realpath(sys.executable), 'implementation': platform.python_implementation(), 'version': platform.python_version(), 'versionInfo': [sys.version_info.major, sys.version_info.minor, sys.version_info.micro], 'platform': sys.platform, 'hasVenv': importlib.util.find_spec('venv') is not None, 'hasEnsurepip': importlib.util.find_spec('ensurepip') is not None, 'libcName': libc_name, 'libcVersion': libc_version}))",
].join("; ");
const pythonExecutableProbeTimeoutMilliseconds = 15_000;

export class PythonExecutableProbe {
  public constructor(private readonly commandExecutor: PythonRuntimeCommandExecutor) {}

  public async findExecutable(
    candidates: readonly string[] = ["python3", "python"],
    signal?: AbortSignal,
  ): Promise<PythonExecutableInfo> {
    throwIfPythonRuntimeCancelled(signal);
    const normalizedCandidates = candidates
      .map((candidate) => candidate.trim())
      .filter((candidate) => candidate.length > 0);
    if (normalizedCandidates.length === 0) {
      throw pythonUnavailable("No Python executable candidates were provided.");
    }

    const failures: string[] = [];
    for (const executablePath of normalizedCandidates) {
      throwIfPythonRuntimeCancelled(signal);
      try {
        const result = await this.commandExecutor.run(
          createPythonProbeCommand(executablePath),
          {
            ...(signal === undefined ? {} : { signal }),
            timeoutMilliseconds: pythonExecutableProbeTimeoutMilliseconds,
          },
        );
        throwIfPythonRuntimeCancelled(signal);
        if (result.exitCode !== 0) {
          failures.push(
            `${executablePath}: exited with ${String(result.exitCode)}${formatDiagnostic(result.stderr)}`,
          );
          continue;
        }

        return parsePythonProbeResult(result.stdout);
      } catch (error) {
        rethrowIfPythonRuntimeCancelled(error, signal);
        failures.push(`${executablePath}: ${errorMessage(error)}`);
      }
    }

    throw pythonUnavailable(
      `Unable to use a system Python executable. ${failures.join("; ")}`,
    );
  }
}

export function createPythonProbeCommand(
  executablePath: string,
): ShellFreeCommandSpec {
  return {
    executablePath,
    arguments: ["-I", "-c", pythonProbeScript],
    shell: false,
  };
}

function parsePythonProbeResult(stdout: string): PythonExecutableInfo {
  let value: unknown;
  try {
    value = JSON.parse(stdout.trim());
  } catch (error) {
    throw new Error(`invalid probe JSON: ${errorMessage(error)}`);
  }

  if (!isObject(value)) {
    throw new Error("invalid probe result");
  }

  const versionInfo = value.versionInfo;
  if (
    !Array.isArray(versionInfo) ||
    versionInfo.length !== 3 ||
    !versionInfo.every(isNonNegativeInteger) ||
    !isString(value.executable) ||
    !isString(value.implementation) ||
    !isString(value.version) ||
    !isString(value.platform) ||
    typeof value.hasVenv !== "boolean" ||
    typeof value.hasEnsurepip !== "boolean" ||
    !isString(value.libcName) ||
    !isString(value.libcVersion)
  ) {
    throw new Error("invalid probe fields");
  }
  if (
    value.executable.length === 0 ||
    value.executable !== value.executable.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value.executable) ||
    !isAbsolute(value.executable) ||
    resolve(value.executable) !== value.executable
  ) {
    throw new Error("invalid canonical Python executable path");
  }

  const major = versionInfo[0];
  const minor = versionInfo[1];
  const patch = versionInfo[2];
  if (major === undefined || minor === undefined || patch === undefined) {
    throw new Error("invalid Python version fields");
  }

  return {
    executablePath: value.executable,
    implementation: value.implementation,
    version: value.version,
    versionInfo: { major, minor, patch },
    platform: value.platform,
    hasVenv: value.hasVenv,
    hasEnsurepip: value.hasEnsurepip,
    libcName: value.libcName,
    libcVersion: value.libcVersion,
  };
}

function pythonUnavailable(message: string): AlriError {
  return new AlriError(message, {
    code: "runtimeInstallFailed",
    hint:
      "Install a compatible CPython with venv support or provide its executable path. ALRI does not modify system Python.",
  });
}

function formatDiagnostic(stderr: string): string {
  const diagnostic = stderr.trim().replace(/\s+/gu, " ").slice(0, 300);
  return diagnostic.length === 0 ? "" : ` (${diagnostic})`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
