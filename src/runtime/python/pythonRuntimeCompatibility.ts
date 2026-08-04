import { AlriError } from "../../domain/errors.js";
import {
  compareDottedVersions,
  isPythonVersionInRange,
} from "./pythonVersion.js";
import type {
  NvidiaEnvironmentInfo,
  PythonExecutableInfo,
  PythonRuntimeDefinition,
} from "./pythonRuntimeTypes.js";

export function assertSupportedRuntimeHost(
  definition: PythonRuntimeDefinition,
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): asserts platform is "linux" {
  if (platform !== "linux") {
    throw new AlriError(
      `${definition.displayName} beta installation is supported only on Linux; received ${platform}.`,
      {
        code: "unsupportedPlatform",
        hint: "Use a Linux host for this beta runtime.",
      },
    );
  }

  if (!definition.supportedArchitectures.includes(architecture)) {
    throw new AlriError(
      `${definition.displayName} does not provide a supported wheel for ${architecture}.`,
      {
        code: "unsupportedPlatform",
        hint: `Use one of: ${definition.supportedArchitectures.join(", ")}.`,
      },
    );
  }
}

export function assertCompatiblePython(
  definition: PythonRuntimeDefinition,
  python: PythonExecutableInfo,
): void {
  if (python.platform !== "linux") {
    throw incompatiblePython(
      definition,
      `Python reports platform ${python.platform}, not Linux`,
    );
  }

  if (python.implementation !== "CPython") {
    throw incompatiblePython(
      definition,
      `${python.implementation} ${python.version} is not CPython`,
    );
  }

  if (!isPythonVersionInRange(python.versionInfo, definition.pythonVersionRange)) {
    throw incompatiblePython(
      definition,
      `CPython ${python.version} is outside ${formatPythonRange(definition)}`,
    );
  }

  if (!python.hasVenv || !python.hasEnsurepip) {
    throw incompatiblePython(
      definition,
      "Python does not provide both venv and ensurepip",
    );
  }

  if (
    python.libcName !== "glibc" ||
    compareDottedVersions(python.libcVersion, definition.minimumGlibcVersion) < 0
  ) {
    throw new AlriError(
      `${definition.displayName} requires glibc ${definition.minimumGlibcVersion} or newer; Python reported ${python.libcName || "unknown libc"} ${python.libcVersion || "unknown version"}.`,
      {
        code: "unsupportedPlatform",
        hint: "Use a compatible glibc-based Linux distribution.",
      },
    );
  }
}

export function assertCompatibleNvidiaEnvironment(
  definition: PythonRuntimeDefinition,
  environment: NvidiaEnvironmentInfo,
): void {
  const requirements = definition.nvidiaRequirements;
  if (
    compareDottedVersions(
      environment.driverSupportedCudaVersion,
      requirements.minimumDriverSupportedCudaVersion,
    ) < 0
  ) {
    throw incompatibleGpu(
      definition,
      `the installed driver reports CUDA ${environment.driverSupportedCudaVersion} compatibility, but CUDA ${requirements.minimumDriverSupportedCudaVersion} or newer is required`,
    );
  }

  const incompatibleDevice = environment.devices.find(
    (device) =>
      compareDottedVersions(
        device.computeCapability,
        requirements.minimumComputeCapability,
      ) < 0,
  );
  if (incompatibleDevice !== undefined) {
    throw incompatibleGpu(
      definition,
      `${incompatibleDevice.name} has compute capability ${incompatibleDevice.computeCapability}, but ${requirements.minimumComputeCapability} or newer is required`,
    );
  }
}

function incompatiblePython(
  definition: PythonRuntimeDefinition,
  reason: string,
): AlriError {
  return new AlriError(
    `Incompatible Python for ${definition.displayName}: ${reason}.`,
    {
      code: "runtimeInstallFailed",
      hint:
        "Install a compatible CPython with venv support or provide its executable path. ALRI does not modify system Python.",
    },
  );
}

function incompatibleGpu(
  definition: PythonRuntimeDefinition,
  reason: string,
): AlriError {
  return new AlriError(
    `Incompatible NVIDIA environment for ${definition.displayName}: ${reason}.`,
    {
      code: "runtimeInstallFailed",
      hint:
        "Update the NVIDIA driver/CUDA environment outside ALRI or choose a compatible runtime package. ALRI never installs GPU drivers or CUDA.",
    },
  );
}

function formatPythonRange(definition: PythonRuntimeDefinition): string {
  const range = definition.pythonVersionRange;
  const minimum = `${range.minimumInclusive.major}.${range.minimumInclusive.minor}`;
  if (range.maximumExclusive === undefined) {
    return `>=${minimum}`;
  }

  return `>=${minimum}, <${range.maximumExclusive.major}.${range.maximumExclusive.minor}`;
}
