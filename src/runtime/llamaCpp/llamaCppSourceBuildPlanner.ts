import { availableParallelism } from "node:os";
import { isAbsolute, join } from "node:path";

import { AlriError } from "../../domain/errors.js";
import type { CommandSpec } from "../../domain/process.js";
import type { RuntimeBackend } from "../../domain/runtime.js";
import {
  currentLlamaCppSourceBuildDialect,
  type LlamaCppSourceBackendDefinitions,
  type LlamaCppSourceBuildDialect,
} from "./llamaCppSourceDialect.js";

export interface LlamaCppSourceBuildRequest {
  readonly tag: string;
  readonly sourceDirectory: string;
  readonly buildDirectory: string;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly backend: RuntimeBackend;
  readonly jobs?: number;
  readonly syclPrecision?: "fp32" | "fp16";
  readonly nativeOptimization?: boolean;
  readonly cmakeDefinitions?: Readonly<Record<string, string | number | boolean>>;
  readonly gitExecutable?: string;
  readonly cmakeExecutable?: string;
}

export interface LlamaCppSourceCommandSpec extends CommandSpec {
  readonly shell: false;
}

export interface LlamaCppSourceBuildPlan {
  readonly resolvedBackend: Exclude<RuntimeBackend, "auto">;
  readonly cloneCommand: LlamaCppSourceCommandSpec;
  readonly revisionCommand: LlamaCppSourceCommandSpec;
  readonly tagRevisionCommand: LlamaCppSourceCommandSpec;
  readonly configureCommand: LlamaCppSourceCommandSpec;
  readonly buildCommand: LlamaCppSourceCommandSpec;
  readonly binarySearchDirectories: readonly string[];
}

export interface LlamaCppSourceCheckoutPlan {
  readonly resolvedBackend: Exclude<RuntimeBackend, "auto">;
  readonly cloneCommand: LlamaCppSourceCommandSpec;
  readonly revisionCommand: LlamaCppSourceCommandSpec;
  readonly tagRevisionCommand: LlamaCppSourceCommandSpec;
}

export const llamaCppRepositoryUrl =
  "https://github.com/ggml-org/llama.cpp.git";
const protectedDefinitions = new Set([
  "CMAKE_BUILD_TYPE",
  "GGML_CUDA",
  "GGML_HIP",
  "GGML_HIPBLAS",
  "GGML_METAL",
  "GGML_NATIVE",
  "GGML_OPENCL",
  "GGML_OPENVINO",
  "GGML_SYCL",
  "GGML_SYCL_F16",
  "GGML_VULKAN",
  "LLAMA_BUILD_COMMON",
  "LLAMA_BUILD_EXAMPLES",
  "LLAMA_BUILD_SERVER",
  "LLAMA_BUILD_TESTS",
  "LLAMA_BUILD_TOOLS",
  "LLAMA_CLBLAST",
  "LLAMA_CUBLAS",
  "LLAMA_CUDA",
  "LLAMA_HIPBLAS",
  "LLAMA_METAL",
  "LLAMA_NATIVE",
  "LLAMA_SYCL",
  "LLAMA_SYCL_F16",
  "LLAMA_VULKAN",
]);

export function createLlamaCppSourceBuildPlan(
  request: LlamaCppSourceBuildRequest,
  dialect: LlamaCppSourceBuildDialect = currentLlamaCppSourceBuildDialect,
): LlamaCppSourceBuildPlan {
  const checkoutPlan = createLlamaCppSourceCheckoutPlan(request);
  const cmakeExecutable = request.cmakeExecutable?.trim() || "cmake";
  const jobs = request.jobs ?? Math.max(1, availableParallelism());
  const definitions = createDefinitions(
    request,
    checkoutPlan.resolvedBackend,
    dialect,
  );

  return {
    ...checkoutPlan,
    configureCommand: {
      executablePath: cmakeExecutable,
      arguments: [
        "-S",
        request.sourceDirectory,
        "-B",
        request.buildDirectory,
        ...Object.entries(definitions)
          .sort(([left], [right]) => left.localeCompare(right, "en"))
          .map(([name, value]) => `-D${name}=${formatDefinitionValue(value)}`),
      ],
      shell: false,
    },
    buildCommand: {
      executablePath: cmakeExecutable,
      arguments: [
        "--build",
        request.buildDirectory,
        "--config",
        "Release",
        "--target",
        "llama-server",
        "llama-cli",
        "llama-bench",
        "llama-quantize",
        "--parallel",
        String(jobs),
      ],
      shell: false,
    },
    binarySearchDirectories: [
      join(request.buildDirectory, "bin", "Release"),
      join(request.buildDirectory, "bin"),
    ],
  };
}

export function createLlamaCppSourceCheckoutPlan(
  request: LlamaCppSourceBuildRequest,
): LlamaCppSourceCheckoutPlan {
  validateRequest(request);
  const resolvedBackend = resolveBackend(request);
  const gitExecutable = request.gitExecutable?.trim() || "git";

  return {
    resolvedBackend,
    cloneCommand: {
      executablePath: gitExecutable,
      arguments: [
        "clone",
        "--filter=blob:none",
        "--depth",
        "1",
        "--branch",
        request.tag,
        "--single-branch",
        llamaCppRepositoryUrl,
        request.sourceDirectory,
      ],
      shell: false,
    },
    revisionCommand: {
      executablePath: gitExecutable,
      arguments: ["rev-parse", "HEAD"],
      workingDirectory: request.sourceDirectory,
      shell: false,
    },
    tagRevisionCommand: {
      executablePath: gitExecutable,
      arguments: [
        "rev-parse",
        "--verify",
        `refs/tags/${request.tag}^{commit}`,
      ],
      workingDirectory: request.sourceDirectory,
      shell: false,
    },
  };
}

function createDefinitions(
  request: LlamaCppSourceBuildRequest,
  backend: Exclude<RuntimeBackend, "auto">,
  dialect: LlamaCppSourceBuildDialect,
): Readonly<Record<string, string | number | boolean>> {
  const definitions: Record<string, string | number | boolean> = {
    CMAKE_BUILD_TYPE: "Release",
    [dialect.backendDefinitions.native]: request.nativeOptimization ?? false,
    [dialect.buildExamplesDefinition]: dialect.layout === "examples",
    [dialect.buildServerDefinition]: true,
    [dialect.buildTestsDefinition]: false,
  };
  if (dialect.buildCommonDefinition !== undefined) {
    definitions[dialect.buildCommonDefinition] = true;
  }
  if (dialect.layout === "tools") {
    if (dialect.buildToolsDefinition === undefined) {
      throw unsupportedDialect(request.tag, "tools build definition");
    }
    definitions[dialect.buildToolsDefinition] = true;
  }

  switch (backend) {
    case "cpu":
      if (request.platform === "darwin") {
        definitions[
          requireBackendDefinition(request.tag, dialect, "metal", backend)
        ] = false;
      }
      break;
    case "metal":
      definitions[
        requireBackendDefinition(request.tag, dialect, "metal", backend)
      ] = true;
      break;
    case "cuda":
      definitions[
        requireBackendDefinition(request.tag, dialect, "cuda", backend)
      ] = true;
      break;
    case "vulkan":
      definitions[
        requireBackendDefinition(request.tag, dialect, "vulkan", backend)
      ] = true;
      if (request.platform === "darwin") {
        definitions[
          requireBackendDefinition(request.tag, dialect, "metal", backend)
        ] = false;
      }
      break;
    case "rocm":
    case "hip":
      definitions[
        requireBackendDefinition(request.tag, dialect, "hip", backend)
      ] = true;
      break;
    case "openvino":
      definitions[
        requireBackendDefinition(request.tag, dialect, "openvino", backend)
      ] = true;
      break;
    case "sycl":
      definitions[
        requireBackendDefinition(request.tag, dialect, "sycl", backend)
      ] = true;
      if (
        dialect.backendDefinitions.syclF16 !== undefined ||
        request.syclPrecision === "fp16"
      ) {
        definitions[
          requireBackendDefinition(request.tag, dialect, "syclF16", backend)
        ] = request.syclPrecision === "fp16";
      }
      break;
    case "opencl":
      definitions[
        requireBackendDefinition(request.tag, dialect, "opencl", backend)
      ] = true;
      break;
  }

  for (const [name, value] of Object.entries(request.cmakeDefinitions ?? {})) {
    definitions[name] = value;
  }
  return definitions;
}

function requireBackendDefinition(
  tag: string,
  dialect: LlamaCppSourceBuildDialect,
  capability: Exclude<keyof LlamaCppSourceBackendDefinitions, "native">,
  backend: Exclude<RuntimeBackend, "auto">,
): string {
  const definition = dialect.backendDefinitions[capability];
  if (definition === undefined) {
    throw unsupportedDialect(tag, `${backend} backend option`);
  }
  return definition;
}

function unsupportedDialect(tag: string, capability: string): AlriError {
  return new AlriError(
    `llama.cpp ${tag} does not declare a supported ${capability}.`,
    {
      code: "unsupportedRuntime",
      hint: "Choose a newer official b-tag or another source backend.",
    },
  );
}

function resolveBackend(
  request: LlamaCppSourceBuildRequest,
): Exclude<RuntimeBackend, "auto"> {
  const backend =
    request.backend === "auto"
      ? request.platform === "darwin" && request.architecture === "arm64"
        ? "metal"
        : "cpu"
      : request.backend;
  if (!supportsTarget(request.platform, request.architecture, backend)) {
    throw new AlriError(
      `llama.cpp source backend ${backend} is not supported for ${request.platform}/${request.architecture}.`,
      {
        code: "unsupportedPlatform",
        hint: "Choose a compatible backend or use an official prebuilt artifact.",
      },
    );
  }
  return backend;
}

function supportsTarget(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  backend: Exclude<RuntimeBackend, "auto">,
): boolean {
  if (backend === "cpu") {
    return (
      (platform === "darwin" && (architecture === "arm64" || architecture === "x64")) ||
      (platform === "linux" && ["arm64", "s390x", "x64"].includes(architecture)) ||
      (platform === "win32" && (architecture === "arm64" || architecture === "x64"))
    );
  }
  if (backend === "metal") {
    return platform === "darwin" && architecture === "arm64";
  }
  if (backend === "cuda") {
    return (
      (platform === "linux" && (architecture === "arm64" || architecture === "x64")) ||
      (platform === "win32" && architecture === "x64")
    );
  }
  if (backend === "vulkan") {
    return (
      (platform === "darwin" || platform === "linux" || platform === "win32") &&
      (architecture === "arm64" || architecture === "x64")
    );
  }
  if (backend === "rocm") {
    return platform === "linux" && architecture === "x64";
  }
  if (backend === "hip") {
    return platform === "win32" && architecture === "x64";
  }
  if (backend === "openvino" || backend === "sycl") {
    return (platform === "linux" || platform === "win32") && architecture === "x64";
  }
  return backend === "opencl" && platform === "win32" && architecture === "arm64";
}

function validateRequest(request: LlamaCppSourceBuildRequest): void {
  const tagMatch = /^b([1-9]\d{0,126})$/u.exec(request.tag);
  if (tagMatch === null) {
    throw invalidBuildRequest("tag must be a canonical exact b-tag");
  }
  const buildNumber = tagMatch[1];
  if (buildNumber === undefined || BigInt(buildNumber) < 3143n) {
    throw invalidBuildRequest("tag must be b3143 or newer");
  }
  if (
    !isAbsolute(request.sourceDirectory) ||
    !isAbsolute(request.buildDirectory) ||
    request.sourceDirectory.includes("\u0000") ||
    request.buildDirectory.includes("\u0000")
  ) {
    throw invalidBuildRequest("sourceDirectory and buildDirectory must be absolute");
  }
  if (
    request.jobs !== undefined &&
    (!Number.isSafeInteger(request.jobs) || request.jobs < 1)
  ) {
    throw invalidBuildRequest("jobs must be a positive integer");
  }
  if (request.syclPrecision !== undefined && request.backend !== "sycl") {
    throw invalidBuildRequest("syclPrecision is only valid for the SYCL backend");
  }
  for (const [name, value] of Object.entries(request.cmakeDefinitions ?? {})) {
    if (!/^[A-Z][A-Z0-9_]*$/u.test(name) || protectedDefinitions.has(name)) {
      throw invalidBuildRequest(`CMake definition ${name} is invalid or managed by ALRI`);
    }
    if (typeof value === "string" && /[\u0000\r\n]/u.test(value)) {
      throw invalidBuildRequest(`CMake definition ${name} has an invalid value`);
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw invalidBuildRequest(`CMake definition ${name} has an invalid value`);
    }
  }
}

function formatDefinitionValue(value: string | number | boolean): string {
  if (typeof value === "boolean") {
    return value ? "ON" : "OFF";
  }
  return String(value);
}

function invalidBuildRequest(reason: string): AlriError {
  return new AlriError(`Invalid llama.cpp source build request: ${reason}.`, {
    code: "invalidArguments",
    exitCode: 2,
  });
}
