import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  resolve,
} from "node:path";

import { AlriError } from "../../domain/errors.js";
import type {
  PythonRuntimeDefinition,
  PythonRuntimeInstallPlan,
  ShellFreeCommandSpec,
} from "./pythonRuntimeTypes.js";

export const virtualEnvironmentDirectoryName = "venv";
export const managedPythonEnvironmentsDirectoryName = "environments";

const packageVerificationScript = [
  "import importlib.metadata, importlib.util, json, platform, sys",
  "distribution_name, import_name = sys.argv[1], sys.argv[2]",
  "print(json.dumps({'distributionVersion': importlib.metadata.version(distribution_name), 'moduleAvailable': importlib.util.find_spec(import_name) is not None, 'implementation': platform.python_implementation(), 'pythonVersion': platform.python_version(), 'versionInfo': [sys.version_info.major, sys.version_info.minor, sys.version_info.micro], 'prefix': sys.prefix, 'basePrefix': sys.base_prefix}))",
].join("; ");

export interface PythonRuntimeInstallPlanInput {
  readonly definition: PythonRuntimeDefinition;
  readonly packageVersion: string;
  readonly installationDirectory: string;
  readonly systemPythonExecutablePath: string;
  readonly virtualEnvironmentDirectory?: string;
}

export function createPythonRuntimeInstallPlan(
  input: PythonRuntimeInstallPlanInput,
): PythonRuntimeInstallPlan {
  const packageVersion = requireExactPackageVersion(input.packageVersion);
  const installationDirectory = requireInstallationDirectory(
    input.installationDirectory,
  );
  const systemPythonExecutablePath = requirePath(
    input.systemPythonExecutablePath,
    "Python executable path",
  );
  const packageRequirement = `${input.definition.packageName}==${packageVersion}`;
  const virtualEnvironmentDirectory =
    input.virtualEnvironmentDirectory === undefined
      ? join(installationDirectory, virtualEnvironmentDirectoryName)
      : requireManagedVirtualEnvironmentDirectory(
          input.virtualEnvironmentDirectory,
          installationDirectory,
        );
  const virtualEnvironmentPythonPath = join(
    virtualEnvironmentDirectory,
    "bin",
    "python",
  );
  const serverExecutablePath = join(
    virtualEnvironmentDirectory,
    "bin",
    input.definition.serverEntryPoint.executableName,
  );

  return {
    runtime: input.definition.runtime,
    packageName: input.definition.packageName,
    packageVersion,
    packageRequirement,
    installationDirectory,
    virtualEnvironmentDirectory,
    systemPythonExecutablePath,
    virtualEnvironmentPythonPath,
    serverExecutablePath,
    createVirtualEnvironmentCommand: shellFreeCommand(
      systemPythonExecutablePath,
      ["-m", "venv", virtualEnvironmentDirectory],
    ),
    installPackageCommand: shellFreeCommand(virtualEnvironmentPythonPath, [
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      "--no-input",
      ...input.definition.pipInstallArguments,
      packageRequirement,
    ]),
    verifyPackageCommand: shellFreeCommand(virtualEnvironmentPythonPath, [
      "-I",
      "-c",
      packageVerificationScript,
      input.definition.packageName,
      input.definition.importName,
    ]),
  };
}

function requireManagedVirtualEnvironmentDirectory(
  value: string,
  installationDirectory: string,
): string {
  const directory = normalize(
    requirePath(value, "virtual environment directory"),
  );
  const environmentsDirectory = join(
    normalize(installationDirectory),
    managedPythonEnvironmentsDirectoryName,
  );
  if (
    !isAbsolute(directory) ||
    dirname(directory) !== environmentsDirectory ||
    !/^[a-zA-Z0-9_-]{1,128}$/u.test(basename(directory))
  ) {
    throw new AlriError(
      "Invalid virtual environment directory: expected a safe child of the managed environments directory.",
      { code: "invalidArguments" },
    );
  }
  return directory;
}

export function requireExactPackageVersion(value: string): string {
  if (
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value) ||
    !/^\d[a-zA-Z0-9]*(?:[._+-][a-zA-Z0-9]+)*$/u.test(value)
  ) {
    throw new AlriError(`Package version must be exact: ${value}`, {
      code: "invalidArguments",
      hint: "Use a concrete version such as 0.26.0; ranges and wildcards are rejected.",
    });
  }

  return value;
}

function shellFreeCommand(
  executablePath: string,
  arguments_: readonly string[],
): ShellFreeCommandSpec {
  return {
    executablePath,
    arguments: arguments_,
    shell: false,
  };
}

function requirePath(value: string, description: string): string {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.includes("\0")) {
    throw new AlriError(`Invalid ${description}.`, {
      code: "invalidArguments",
    });
  }
  return normalized;
}

export function requireInstallationDirectory(value: string): string {
  if (
    value.length === 0 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value) ||
    !isAbsolute(value) ||
    resolve(value) !== value ||
    dirname(value) === value
  ) {
    throw new AlriError(
      "Invalid installation directory: expected a normalized, non-root absolute path with no surrounding whitespace or control characters.",
      { code: "invalidArguments" },
    );
  }
  return value;
}
