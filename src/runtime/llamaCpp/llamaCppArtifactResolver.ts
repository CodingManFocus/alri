import { AlriError } from "../../domain/errors.js";
import type { RuntimeBackend } from "../../domain/runtime.js";
import type {
  LlamaCppArtifactResolution,
  LlamaCppArtifactTarget,
  LlamaCppRelease,
  LlamaCppReleaseAsset,
  LlamaCppResolvedBackend,
} from "./llamaCppTypes.js";

interface VersionedArtifact {
  readonly version: string;
  readonly asset: LlamaCppReleaseAsset;
}

export function resolveLlamaCppArtifacts(
  release: LlamaCppRelease,
  target: LlamaCppArtifactTarget,
): LlamaCppArtifactResolution {
  validateCudaVersion(target);
  validateSyclPrecision(target);
  const resolvedBackend = resolveBackend(target);

  switch (target.platform) {
    case "darwin":
      return resolveMacOsArtifacts(release, target, resolvedBackend);
    case "linux":
      return resolveUbuntuArtifacts(release, target, resolvedBackend);
    case "win32":
      return resolveWindowsArtifacts(release, target, resolvedBackend);
    default:
      throw unsupportedTarget(target, resolvedBackend);
  }
}

function resolveBackend(
  target: LlamaCppArtifactTarget,
): LlamaCppResolvedBackend {
  if (target.backend !== "auto") {
    return target.backend;
  }
  return target.platform === "darwin" && target.architecture === "arm64"
    ? "metal"
    : "cpu";
}

function resolveMacOsArtifacts(
  release: LlamaCppRelease,
  target: LlamaCppArtifactTarget,
  backend: LlamaCppResolvedBackend,
): LlamaCppArtifactResolution {
  const architecture = target.architecture;
  const supportedBackend =
    backend === "cpu" || (backend === "metal" && architecture === "arm64");
  if (
    (architecture !== "arm64" && architecture !== "x64") ||
    !supportedBackend
  ) {
    throw unsupportedTarget(target, backend);
  }

  const primaryArtifact = findExactArtifact(
    release,
    `llama-${release.tag}-bin-macos-${architecture}.tar.gz`,
    target,
    backend,
  );
  return resolution(backend, primaryArtifact);
}

function resolveUbuntuArtifacts(
  release: LlamaCppRelease,
  target: LlamaCppArtifactTarget,
  backend: LlamaCppResolvedBackend,
): LlamaCppArtifactResolution {
  const tag = escapeRegularExpression(release.tag);

  switch (backend) {
    case "cpu": {
      if (!isOneOf(target.architecture, ["x64", "arm64", "s390x"])) {
        throw unsupportedTarget(target, backend);
      }
      return resolution(
        backend,
        findExactArtifact(
          release,
          `llama-${release.tag}-bin-ubuntu-${target.architecture}.tar.gz`,
          target,
          backend,
        ),
      );
    }
    case "vulkan": {
      if (!isOneOf(target.architecture, ["x64", "arm64"])) {
        throw unsupportedTarget(target, backend);
      }
      return resolution(
        backend,
        findExactArtifact(
          release,
          `llama-${release.tag}-bin-ubuntu-vulkan-${target.architecture}.tar.gz`,
          target,
          backend,
        ),
      );
    }
    case "rocm": {
      requireArchitecture(target, backend, "x64");
      const primaryArtifact = selectVersionedArtifact(
        release,
        new RegExp(
          `^llama-${tag}-bin-ubuntu-rocm-([0-9]+(?:\\.[0-9]+)*)-x64\\.tar\\.gz$`,
          "u",
        ),
        "highest",
        target,
        backend,
      ).asset;
      return resolution(backend, primaryArtifact);
    }
    case "openvino": {
      requireArchitecture(target, backend, "x64");
      const primaryArtifact = selectVersionedArtifact(
        release,
        new RegExp(
          `^llama-${tag}-bin-ubuntu-openvino-([0-9]+(?:\\.[0-9]+)*)-x64\\.tar\\.gz$`,
          "u",
        ),
        "highest",
        target,
        backend,
      ).asset;
      return resolution(backend, primaryArtifact);
    }
    case "sycl": {
      requireArchitecture(target, backend, "x64");
      const precision = target.syclPrecision ?? "fp32";
      return resolution(
        backend,
        findExactArtifact(
          release,
          `llama-${release.tag}-bin-ubuntu-sycl-${precision}-x64.tar.gz`,
          target,
          backend,
        ),
      );
    }
    default:
      throw unsupportedTarget(target, backend);
  }
}

function resolveWindowsArtifacts(
  release: LlamaCppRelease,
  target: LlamaCppArtifactTarget,
  backend: LlamaCppResolvedBackend,
): LlamaCppArtifactResolution {
  const tag = escapeRegularExpression(release.tag);

  switch (backend) {
    case "cpu": {
      if (!isOneOf(target.architecture, ["x64", "arm64"])) {
        throw unsupportedTarget(target, backend);
      }
      return resolution(
        backend,
        findExactArtifact(
          release,
          `llama-${release.tag}-bin-win-cpu-${target.architecture}.zip`,
          target,
          backend,
        ),
      );
    }
    case "cuda": {
      requireArchitecture(target, backend, "x64");
      const cudaArtifact = selectVersionedArtifact(
        release,
        new RegExp(
          `^llama-${tag}-bin-win-cuda-([0-9]+(?:\\.[0-9]+)*)-x64\\.zip$`,
          "u",
        ),
        "lowest",
        target,
        backend,
        target.cudaVersion,
      );
      const cudartArtifact = findExactArtifact(
        release,
        `cudart-llama-bin-win-cuda-${cudaArtifact.version}-x64.zip`,
        target,
        backend,
      );
      return resolution(backend, cudaArtifact.asset, [cudartArtifact]);
    }
    case "vulkan":
      requireArchitecture(target, backend, "x64");
      return resolution(
        backend,
        findExactArtifact(
          release,
          `llama-${release.tag}-bin-win-vulkan-x64.zip`,
          target,
          backend,
        ),
      );
    case "openvino": {
      requireArchitecture(target, backend, "x64");
      const primaryArtifact = selectVersionedArtifact(
        release,
        new RegExp(
          `^llama-${tag}-bin-win-openvino-([0-9]+(?:\\.[0-9]+)*)-x64\\.zip$`,
          "u",
        ),
        "highest",
        target,
        backend,
      ).asset;
      return resolution(backend, primaryArtifact);
    }
    case "sycl":
      requireArchitecture(target, backend, "x64");
      return resolution(
        backend,
        findExactArtifact(
          release,
          `llama-${release.tag}-bin-win-sycl-x64.zip`,
          target,
          backend,
        ),
      );
    case "hip":
      requireArchitecture(target, backend, "x64");
      return resolution(
        backend,
        findExactArtifact(
          release,
          `llama-${release.tag}-bin-win-hip-radeon-x64.zip`,
          target,
          backend,
        ),
      );
    case "opencl":
      requireArchitecture(target, backend, "arm64");
      return resolution(
        backend,
        findExactArtifact(
          release,
          `llama-${release.tag}-bin-win-opencl-adreno-arm64.zip`,
          target,
          backend,
        ),
      );
    default:
      throw unsupportedTarget(target, backend);
  }
}

function findExactArtifact(
  release: LlamaCppRelease,
  expectedName: string,
  target: LlamaCppArtifactTarget,
  backend: LlamaCppResolvedBackend,
): LlamaCppReleaseAsset {
  const matches = release.assets.filter((asset) => asset.name === expectedName);
  if (matches.length === 0) {
    throw missingArtifact(release, target, backend, expectedName);
  }
  if (matches.length > 1) {
    throw ambiguousArtifact(release, expectedName);
  }
  return matches[0] as LlamaCppReleaseAsset;
}

function selectVersionedArtifact(
  release: LlamaCppRelease,
  pattern: RegExp,
  order: "highest" | "lowest",
  target: LlamaCppArtifactTarget,
  backend: LlamaCppResolvedBackend,
  requestedVersion?: string,
): VersionedArtifact {
  const candidates = release.assets.flatMap((asset) => {
    const match = pattern.exec(asset.name);
    const version = match?.[1];
    return version === undefined ? [] : [{ version, asset }];
  });
  const matchingCandidates =
    requestedVersion === undefined
      ? candidates
      : candidates.filter((candidate) => candidate.version === requestedVersion);

  if (matchingCandidates.length === 0) {
    const description =
      requestedVersion === undefined
        ? `${backend} artifact`
        : `${backend} ${requestedVersion} artifact`;
    throw missingArtifact(release, target, backend, description);
  }

  matchingCandidates.sort((left, right) => {
    const comparison = compareNumericVersions(left.version, right.version);
    if (comparison !== 0) {
      return order === "highest" ? -comparison : comparison;
    }
    return left.asset.name.localeCompare(right.asset.name, "en");
  });

  const selected = matchingCandidates[0] as VersionedArtifact;
  if (
    matchingCandidates.length > 1 &&
    matchingCandidates[1]?.version === selected.version
  ) {
    throw ambiguousArtifact(release, `${backend} ${selected.version}`);
  }
  return selected;
}

function compareNumericVersions(left: string, right: string): number {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  const length = Math.max(leftParts.length, rightParts.length);

  for (let index = 0; index < length; index += 1) {
    const leftPart = leftParts[index] ?? 0;
    const rightPart = rightParts[index] ?? 0;
    if (leftPart !== rightPart) {
      return leftPart - rightPart;
    }
  }
  return 0;
}

function resolution(
  resolvedBackend: LlamaCppResolvedBackend,
  primaryArtifact: LlamaCppReleaseAsset,
  sidecarArtifacts: readonly LlamaCppReleaseAsset[] = [],
): LlamaCppArtifactResolution {
  return { resolvedBackend, primaryArtifact, sidecarArtifacts };
}

function validateCudaVersion(target: LlamaCppArtifactTarget): void {
  if (target.cudaVersion === undefined) {
    return;
  }
  if (
    target.backend !== "cuda" ||
    !/^[0-9]+(?:\.[0-9]+)*$/u.test(target.cudaVersion)
  ) {
    throw new AlriError(
      "cudaVersion is only valid for the CUDA backend and must be numeric.",
      {
        code: "invalidArguments",
        hint: "Use a version provided by the release, such as 12.4 or 13.3.",
      },
    );
  }
}

function validateSyclPrecision(target: LlamaCppArtifactTarget): void {
  if (target.syclPrecision === undefined) {
    return;
  }
  if (
    target.backend !== "sycl" ||
    target.platform !== "linux" ||
    (target.syclPrecision !== "fp32" && target.syclPrecision !== "fp16")
  ) {
    throw new AlriError(
      "syclPrecision is only valid for the Linux SYCL backend.",
      {
        code: "invalidArguments",
        hint: "Use fp32 for accuracy or fp16 for the Linux SYCL variant.",
      },
    );
  }
}

function requireArchitecture(
  target: LlamaCppArtifactTarget,
  backend: LlamaCppResolvedBackend,
  architecture: NodeJS.Architecture,
): void {
  if (target.architecture !== architecture) {
    throw unsupportedTarget(target, backend);
  }
}

function unsupportedTarget(
  target: LlamaCppArtifactTarget,
  backend: RuntimeBackend,
): AlriError {
  return new AlriError(
    `llama.cpp does not publish a ${backend} artifact for ${target.platform}/${target.architecture}.`,
    {
      code: "unsupportedPlatform",
      hint: "Choose a backend and architecture from the official llama.cpp release matrix.",
    },
  );
}

function missingArtifact(
  release: LlamaCppRelease,
  target: LlamaCppArtifactTarget,
  backend: LlamaCppResolvedBackend,
  expected: string,
): AlriError {
  return new AlriError(
    `llama.cpp release ${release.tag} does not contain the required ${backend} artifact for ${target.platform}/${target.architecture}: ${expected}.`,
    {
      code: "runtimeInstallFailed",
      hint: "Try another llama.cpp release or choose a supported backend.",
    },
  );
}

function ambiguousArtifact(
  release: LlamaCppRelease,
  description: string,
): AlriError {
  return new AlriError(
    `llama.cpp release ${release.tag} contains ambiguous assets for ${description}.`,
    {
      code: "stateInvalid",
      hint: "Use an official llama.cpp release with one asset per target.",
    },
  );
}

function isOneOf<T>(value: T, candidates: readonly T[]): boolean {
  return candidates.includes(value);
}

function escapeRegularExpression(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
