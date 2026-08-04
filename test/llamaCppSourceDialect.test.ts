import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import {
  detectLlamaCppSourceBuildDialect,
  llamaCppSourceCmakeFileMaximumBytes,
} from "../src/runtime/llamaCpp/llamaCppSourceDialect.js";

test("detects the LLAMA/examples profile used by b3143 through b3233", async () => {
  const sourceDirectory = await createDialectFixture({
    layout: "examples",
    optionDialect: "llama",
    backendOptions: [
      "LLAMA_NATIVE",
      "LLAMA_CUDA",
      "LLAMA_CUBLAS",
      "LLAMA_HIPBLAS",
      "LLAMA_METAL",
      "LLAMA_SYCL",
      "LLAMA_SYCL_F16",
      "LLAMA_VULKAN",
    ],
  });

  const dialect = await detectLlamaCppSourceBuildDialect(sourceDirectory);

  assert.equal(dialect.name, "llamaExamples");
  assert.equal(dialect.layout, "examples");
  assert.equal(dialect.buildToolsDefinition, undefined);
  assert.equal(dialect.backendDefinitions.native, "LLAMA_NATIVE");
  assert.equal(dialect.backendDefinitions.cuda, "LLAMA_CUDA");
  assert.equal(dialect.backendDefinitions.hip, "LLAMA_HIPBLAS");
  assert.equal(dialect.backendDefinitions.opencl, undefined);
});

test("detects the GGML/examples profile and its historical HIPBLAS alias", async () => {
  const sourceDirectory = await createDialectFixture({
    layout: "examples",
    optionDialect: "ggml",
    backendOptions: [
      "GGML_NATIVE",
      "GGML_CUDA",
      "GGML_HIPBLAS",
      "GGML_METAL",
      "GGML_SYCL",
      "GGML_SYCL_F16",
      "GGML_VULKAN",
    ],
  });

  const dialect = await detectLlamaCppSourceBuildDialect(sourceDirectory);

  assert.equal(dialect.name, "ggmlExamples");
  assert.equal(dialect.layout, "examples");
  assert.equal(dialect.buildCommonDefinition, "LLAMA_BUILD_COMMON");
  assert.equal(dialect.backendDefinitions.hip, "GGML_HIPBLAS");
});

test("detects the GGML/tools profile across the main to cli directory move", async () => {
  for (const cliDirectory of ["main", "cli"] as const) {
    const sourceDirectory = await createDialectFixture({
      layout: "tools",
      optionDialect: "ggml",
      cliDirectory,
      backendOptions: [
        "GGML_NATIVE",
        "GGML_CUDA",
        "GGML_HIP",
        "GGML_METAL",
        "GGML_OPENCL",
        "GGML_OPENVINO",
        "GGML_SYCL",
        "GGML_SYCL_F16",
        "GGML_VULKAN",
      ],
    });

    const dialect = await detectLlamaCppSourceBuildDialect(sourceDirectory);

    assert.equal(dialect.name, "ggmlTools");
    assert.equal(dialect.buildToolsDefinition, "LLAMA_BUILD_TOOLS");
    assert.equal(dialect.backendDefinitions.hip, "GGML_HIP");
    assert.equal(dialect.backendDefinitions.openvino, "GGML_OPENVINO");
  }
});

test("fails closed when a fixed target or backend option profile is missing", async () => {
  const missingTarget = await createDialectFixture({
    layout: "examples",
    optionDialect: "ggml",
    backendOptions: ["GGML_NATIVE"],
    omitTarget: "llama-server",
  });
  await assert.rejects(
    detectLlamaCppSourceBuildDialect(missingTarget),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "runtimeInstallFailed" &&
      error.message.includes("llama-server"),
  );

  const missingOptions = await createDialectFixture({
    layout: "examples",
    optionDialect: "none",
    backendOptions: [],
  });
  await assert.rejects(
    detectLlamaCppSourceBuildDialect(missingOptions),
    /exactly one LLAMA_NATIVE or GGML_NATIVE/u,
  );
});

test("rejects oversized fixed CMake files before interpreting them", async () => {
  const sourceDirectory = await mkdtemp(
    join(tmpdir(), "alri-llama-dialect-size-"),
  );
  await writeFile(
    join(sourceDirectory, "CMakeLists.txt"),
    "x".repeat(llamaCppSourceCmakeFileMaximumBytes + 1),
  );

  await assert.rejects(
    detectLlamaCppSourceBuildDialect(sourceDirectory),
    /size boundary/u,
  );
});

interface DialectFixtureOptions {
  readonly layout: "examples" | "tools";
  readonly optionDialect: "llama" | "ggml" | "none";
  readonly backendOptions: readonly string[];
  readonly cliDirectory?: "main" | "cli";
  readonly omitTarget?: "llama-cli" | "llama-server" | "llama-bench" | "llama-quantize";
}

async function createDialectFixture(
  options: DialectFixtureOptions,
): Promise<string> {
  const sourceDirectory = await mkdtemp(
    join(tmpdir(), "alri-llama-dialect-"),
  );
  const rootOptions = [
    "LLAMA_BUILD_COMMON",
    "LLAMA_BUILD_EXAMPLES",
    "LLAMA_BUILD_SERVER",
    "LLAMA_BUILD_TESTS",
    ...(options.layout === "tools" ? ["LLAMA_BUILD_TOOLS"] : []),
    ...(options.optionDialect === "llama" ? options.backendOptions : []),
  ];
  await writeCmakeFile(
    join(sourceDirectory, "CMakeLists.txt"),
    rootOptions.map(cmakeOption).join("\n"),
  );
  if (options.optionDialect === "ggml") {
    await writeCmakeFile(
      join(sourceDirectory, "ggml", "CMakeLists.txt"),
      options.backendOptions.map(cmakeOption).join("\n"),
    );
  }

  const baseDirectory = join(sourceDirectory, options.layout);
  const cliDirectory =
    options.layout === "tools" ? options.cliDirectory ?? "main" : "main";
  const targets = [
    { directory: cliDirectory, target: "llama-cli" },
    { directory: "server", target: "llama-server" },
    { directory: "llama-bench", target: "llama-bench" },
    { directory: "quantize", target: "llama-quantize" },
  ] as const;
  for (const target of targets) {
    if (target.target === options.omitTarget) {
      continue;
    }
    await writeCmakeFile(
      join(baseDirectory, target.directory, "CMakeLists.txt"),
      `set(TARGET ${target.target})`,
    );
  }
  return sourceDirectory;
}

function cmakeOption(name: string): string {
  return `option(${name} "fixture" OFF)`;
}

async function writeCmakeFile(filePath: string, contents: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${contents}\n`, "utf8");
}
