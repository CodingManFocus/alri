import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { AlriError } from "../../domain/errors.js";

export type LlamaCppSourceBuildDialectName =
  | "llamaExamples"
  | "ggmlExamples"
  | "ggmlTools";

export type LlamaCppSourceBuildLayout = "examples" | "tools";

export interface LlamaCppSourceBackendDefinitions {
  readonly native: string;
  readonly cuda?: string;
  readonly hip?: string;
  readonly metal?: string;
  readonly opencl?: string;
  readonly openvino?: string;
  readonly sycl?: string;
  readonly syclF16?: string;
  readonly vulkan?: string;
}

export interface LlamaCppSourceBuildDialect {
  readonly name: LlamaCppSourceBuildDialectName;
  readonly layout: LlamaCppSourceBuildLayout;
  readonly buildCommonDefinition?: string;
  readonly buildExamplesDefinition: string;
  readonly buildServerDefinition: string;
  readonly buildTestsDefinition: string;
  readonly buildToolsDefinition?: string;
  readonly backendDefinitions: LlamaCppSourceBackendDefinitions;
}

export const llamaCppSourceCmakeFileMaximumBytes = 1024 * 1024;

const rootCmakeRelativePath = "CMakeLists.txt";
const ggmlCmakeRelativePath = "ggml/CMakeLists.txt";

const targetFiles = {
  examples: {
    cli: ["examples/main/CMakeLists.txt"],
    server: ["examples/server/CMakeLists.txt"],
    bench: ["examples/llama-bench/CMakeLists.txt"],
    quantize: ["examples/quantize/CMakeLists.txt"],
  },
  tools: {
    cli: ["tools/main/CMakeLists.txt", "tools/cli/CMakeLists.txt"],
    server: ["tools/server/CMakeLists.txt"],
    bench: ["tools/llama-bench/CMakeLists.txt"],
    quantize: ["tools/quantize/CMakeLists.txt"],
  },
} as const;

export async function detectLlamaCppSourceBuildDialect(
  sourceDirectory: string,
  signal?: AbortSignal,
): Promise<LlamaCppSourceBuildDialect> {
  validateSourceDirectory(sourceDirectory);
  signal?.throwIfAborted();

  const rootCmake = await readRequiredCmakeFile(
    sourceDirectory,
    rootCmakeRelativePath,
    signal,
  );
  const declaresBuildTools = declaresOption(rootCmake, "LLAMA_BUILD_TOOLS");
  const layout: LlamaCppSourceBuildLayout = declaresBuildTools
    ? "tools"
    : "examples";

  requireOption(rootCmake, "LLAMA_BUILD_EXAMPLES", rootCmakeRelativePath);
  requireOption(rootCmake, "LLAMA_BUILD_SERVER", rootCmakeRelativePath);
  requireOption(rootCmake, "LLAMA_BUILD_TESTS", rootCmakeRelativePath);
  if (layout === "tools") {
    requireOption(rootCmake, "LLAMA_BUILD_TOOLS", rootCmakeRelativePath);
  }
  await assertExpectedTargets(sourceDirectory, layout, signal);

  const ggmlCmake = await readOptionalCmakeFile(
    sourceDirectory,
    ggmlCmakeRelativePath,
    signal,
  );
  const declaresLlamaOptions = declaresOption(rootCmake, "LLAMA_NATIVE");
  const declaresGgmlOptions =
    ggmlCmake !== undefined && declaresOption(ggmlCmake, "GGML_NATIVE");
  if (declaresLlamaOptions === declaresGgmlOptions) {
    throw unsupportedDialect(
      "expected exactly one LLAMA_NATIVE or GGML_NATIVE option declaration",
    );
  }
  if (layout === "tools" && !declaresGgmlOptions) {
    throw unsupportedDialect(
      "the tools layout must declare GGML backend options",
    );
  }

  const optionContents = declaresGgmlOptions
    ? (ggmlCmake as string)
    : rootCmake;
  const optionPrefix = declaresGgmlOptions ? "GGML" : "LLAMA";
  const nativeDefinition = `${optionPrefix}_NATIVE`;
  requireOption(
    optionContents,
    nativeDefinition,
    declaresGgmlOptions ? ggmlCmakeRelativePath : rootCmakeRelativePath,
  );

  const backendDefinitions: LlamaCppSourceBackendDefinitions = {
    native: nativeDefinition,
    ...optionalDefinition(optionContents, [
      `${optionPrefix}_CUDA`,
      ...(declaresGgmlOptions ? [] : ["LLAMA_CUBLAS"]),
    ], "cuda"),
    ...optionalDefinition(optionContents, [
      ...(declaresGgmlOptions ? ["GGML_HIP", "GGML_HIPBLAS"] : []),
      ...(!declaresGgmlOptions ? ["LLAMA_HIPBLAS"] : []),
    ], "hip"),
    ...optionalDefinition(optionContents, [`${optionPrefix}_METAL`], "metal"),
    ...optionalDefinition(optionContents, ["GGML_OPENCL"], "opencl"),
    ...optionalDefinition(optionContents, ["GGML_OPENVINO"], "openvino"),
    ...optionalDefinition(optionContents, [`${optionPrefix}_SYCL`], "sycl"),
    ...optionalDefinition(
      optionContents,
      [`${optionPrefix}_SYCL_F16`],
      "syclF16",
    ),
    ...optionalDefinition(
      optionContents,
      [`${optionPrefix}_VULKAN`],
      "vulkan",
    ),
  };

  return {
    name: declaresGgmlOptions
      ? layout === "tools"
        ? "ggmlTools"
        : "ggmlExamples"
      : "llamaExamples",
    layout,
    ...(declaresOption(rootCmake, "LLAMA_BUILD_COMMON")
      ? { buildCommonDefinition: "LLAMA_BUILD_COMMON" }
      : {}),
    buildExamplesDefinition: "LLAMA_BUILD_EXAMPLES",
    buildServerDefinition: "LLAMA_BUILD_SERVER",
    buildTestsDefinition: "LLAMA_BUILD_TESTS",
    ...(layout === "tools"
      ? { buildToolsDefinition: "LLAMA_BUILD_TOOLS" }
      : {}),
    backendDefinitions,
  };
}

export const currentLlamaCppSourceBuildDialect: LlamaCppSourceBuildDialect = {
  name: "ggmlTools",
  layout: "tools",
  buildCommonDefinition: "LLAMA_BUILD_COMMON",
  buildExamplesDefinition: "LLAMA_BUILD_EXAMPLES",
  buildServerDefinition: "LLAMA_BUILD_SERVER",
  buildTestsDefinition: "LLAMA_BUILD_TESTS",
  buildToolsDefinition: "LLAMA_BUILD_TOOLS",
  backendDefinitions: {
    native: "GGML_NATIVE",
    cuda: "GGML_CUDA",
    hip: "GGML_HIP",
    metal: "GGML_METAL",
    opencl: "GGML_OPENCL",
    openvino: "GGML_OPENVINO",
    sycl: "GGML_SYCL",
    syclF16: "GGML_SYCL_F16",
    vulkan: "GGML_VULKAN",
  },
};

async function assertExpectedTargets(
  sourceDirectory: string,
  layout: LlamaCppSourceBuildLayout,
  signal: AbortSignal | undefined,
): Promise<void> {
  const files = targetFiles[layout];
  await requireTarget(sourceDirectory, files.cli, "llama-cli", signal);
  await requireTarget(sourceDirectory, files.server, "llama-server", signal);
  await requireTarget(sourceDirectory, files.bench, "llama-bench", signal);
  await requireTarget(
    sourceDirectory,
    files.quantize,
    "llama-quantize",
    signal,
  );
}

async function requireTarget(
  sourceDirectory: string,
  relativePaths: readonly string[],
  target: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const existing: Array<{ readonly path: string; readonly contents: string }> = [];
  for (const relativePath of relativePaths) {
    const contents = await readOptionalCmakeFile(
      sourceDirectory,
      relativePath,
      signal,
    );
    if (contents !== undefined) {
      existing.push({ path: relativePath, contents });
    }
  }
  if (existing.length !== 1) {
    throw unsupportedDialect(
      existing.length === 0
        ? `missing fixed CMake file for target ${target}`
        : `multiple fixed CMake files declare candidate target ${target}`,
    );
  }
  const file = existing[0];
  if (file === undefined || !declaresTarget(file.contents, target)) {
    throw unsupportedDialect(
      `expected target ${target} in ${file?.path ?? "its fixed CMake file"}`,
    );
  }
}

async function readRequiredCmakeFile(
  sourceDirectory: string,
  relativePath: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const contents = await readOptionalCmakeFile(
    sourceDirectory,
    relativePath,
    signal,
  );
  if (contents === undefined) {
    throw unsupportedDialect(`missing fixed CMake file ${relativePath}`);
  }
  return contents;
}

async function readOptionalCmakeFile(
  sourceDirectory: string,
  relativePath: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  const filePath = join(sourceDirectory, ...relativePath.split("/"));
  let fileStats;
  try {
    fileStats = await lstat(filePath);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  if (!fileStats.isFile()) {
    throw unsupportedDialect(
      `fixed CMake path ${relativePath} must be a regular file`,
    );
  }
  if (
    fileStats.size <= 0 ||
    fileStats.size > llamaCppSourceCmakeFileMaximumBytes
  ) {
    throw unsupportedDialect(
      `fixed CMake file ${relativePath} exceeds the accepted size boundary`,
    );
  }
  const contents = await readFile(filePath, "utf8");
  signal?.throwIfAborted();
  if (
    Buffer.byteLength(contents) > llamaCppSourceCmakeFileMaximumBytes ||
    contents.includes("\uFFFD")
  ) {
    throw unsupportedDialect(
      `fixed CMake file ${relativePath} is too large or is not valid UTF-8 text`,
    );
  }
  return contents;
}

function declaresOption(contents: string, name: string): boolean {
  return new RegExp(
    `^[ \\t]*option[ \\t]*\\([ \\t]*${escapeRegularExpression(name)}(?:[ \\t\\r\\n]|\\))`,
    "mu",
  ).test(contents);
}

function declaresTarget(contents: string, target: string): boolean {
  return new RegExp(
    `^[ \\t]*set[ \\t]*\\([ \\t]*TARGET[ \\t]+${escapeRegularExpression(target)}(?:[ \\t\\r\\n]|\\))`,
    "mu",
  ).test(contents);
}

function requireOption(
  contents: string,
  name: string,
  relativePath: string,
): void {
  if (!declaresOption(contents, name)) {
    throw unsupportedDialect(
      `expected option ${name} in ${relativePath}`,
    );
  }
}

function optionalDefinition<
  Name extends keyof Omit<LlamaCppSourceBackendDefinitions, "native">,
>(
  contents: string,
  candidates: readonly string[],
  property: Name,
): Readonly<Partial<Pick<LlamaCppSourceBackendDefinitions, Name>>> {
  const definition = candidates.find((name) => declaresOption(contents, name));
  return definition === undefined
    ? ({} as Readonly<Partial<Pick<LlamaCppSourceBackendDefinitions, Name>>>)
    : ({ [property]: definition } as Pick<
        LlamaCppSourceBackendDefinitions,
        Name
      >);
}

function validateSourceDirectory(sourceDirectory: string): void {
  if (
    !isAbsolute(sourceDirectory) ||
    sourceDirectory !== resolve(sourceDirectory) ||
    sourceDirectory.includes("\u0000")
  ) {
    throw new AlriError(
      "llama.cpp source dialect detection requires a normalized absolute source directory.",
      { code: "runtimeInstallFailed" },
    );
  }
}

function escapeRegularExpression(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function unsupportedDialect(reason: string): AlriError {
  return new AlriError(`Unsupported llama.cpp source CMake dialect: ${reason}.`, {
    code: "runtimeInstallFailed",
    hint:
      "Use an official llama.cpp b-tag at or above b3143 whose fixed CMake declarations match a supported ALRI profile.",
  });
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
