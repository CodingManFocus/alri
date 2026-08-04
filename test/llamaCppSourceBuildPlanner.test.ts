import assert from "node:assert/strict";
import test from "node:test";

import { createLlamaCppSourceBuildPlan } from "../src/runtime/llamaCpp/llamaCppSourceBuildPlanner.js";
import type { LlamaCppSourceBuildDialect } from "../src/runtime/llamaCpp/llamaCppSourceDialect.js";

const llamaExamplesDialect: LlamaCppSourceBuildDialect = {
  name: "llamaExamples",
  layout: "examples",
  buildExamplesDefinition: "LLAMA_BUILD_EXAMPLES",
  buildServerDefinition: "LLAMA_BUILD_SERVER",
  buildTestsDefinition: "LLAMA_BUILD_TESTS",
  backendDefinitions: {
    native: "LLAMA_NATIVE",
    cuda: "LLAMA_CUDA",
    hip: "LLAMA_HIPBLAS",
    metal: "LLAMA_METAL",
    sycl: "LLAMA_SYCL",
    syclF16: "LLAMA_SYCL_F16",
    vulkan: "LLAMA_VULKAN",
  },
};

const ggmlExamplesDialect: LlamaCppSourceBuildDialect = {
  name: "ggmlExamples",
  layout: "examples",
  buildCommonDefinition: "LLAMA_BUILD_COMMON",
  buildExamplesDefinition: "LLAMA_BUILD_EXAMPLES",
  buildServerDefinition: "LLAMA_BUILD_SERVER",
  buildTestsDefinition: "LLAMA_BUILD_TESTS",
  backendDefinitions: {
    native: "GGML_NATIVE",
    cuda: "GGML_CUDA",
    hip: "GGML_HIPBLAS",
    metal: "GGML_METAL",
    sycl: "GGML_SYCL",
    syclF16: "GGML_SYCL_F16",
    vulkan: "GGML_VULKAN",
  },
};

test("plans a pinned Linux CUDA source build without a shell", () => {
  const plan = createLlamaCppSourceBuildPlan({
    tag: "b10250",
    sourceDirectory: "/tmp/alri/source",
    buildDirectory: "/tmp/alri/build",
    platform: "linux",
    architecture: "x64",
    backend: "cuda",
    jobs: 4,
  });

  assert.equal(plan.resolvedBackend, "cuda");
  assert.ok(
    [
      plan.cloneCommand,
      plan.revisionCommand,
      plan.tagRevisionCommand,
      plan.configureCommand,
      plan.buildCommand,
    ].every((command) => command.shell === false),
  );
  assert.deepEqual(plan.cloneCommand.arguments.slice(0, 6), [
    "clone",
    "--filter=blob:none",
    "--depth",
    "1",
    "--branch",
    "b10250",
  ]);
  assert.ok(plan.configureCommand.arguments.includes("-DGGML_CUDA=ON"));
  assert.ok(plan.configureCommand.arguments.includes("-DGGML_NATIVE=OFF"));
  assert.deepEqual(plan.buildCommand.arguments.slice(-2), ["--parallel", "4"]);
  assert.deepEqual(plan.tagRevisionCommand.arguments, [
    "rev-parse",
    "--verify",
    "refs/tags/b10250^{commit}",
  ]);
});

test("plans deterministic SYCL precision and macOS CPU settings", () => {
  const sycl = createLlamaCppSourceBuildPlan({
    tag: "b10250",
    sourceDirectory: "/tmp/alri/source",
    buildDirectory: "/tmp/alri/build",
    platform: "linux",
    architecture: "x64",
    backend: "sycl",
    syclPrecision: "fp16",
  });
  const cpu = createLlamaCppSourceBuildPlan({
    tag: "b10250",
    sourceDirectory: "/tmp/alri/source",
    buildDirectory: "/tmp/alri/build",
    platform: "darwin",
    architecture: "arm64",
    backend: "cpu",
  });

  assert.ok(sycl.configureCommand.arguments.includes("-DGGML_SYCL_F16=ON"));
  assert.ok(cpu.configureCommand.arguments.includes("-DGGML_METAL=OFF"));
});

test("maps detected examples dialects to their declared backend aliases", () => {
  const llama = createLlamaCppSourceBuildPlan(
    {
      tag: "b3143",
      sourceDirectory: "/tmp/alri/source",
      buildDirectory: "/tmp/alri/build",
      platform: "linux",
      architecture: "x64",
      backend: "cuda",
    },
    llamaExamplesDialect,
  );
  const ggml = createLlamaCppSourceBuildPlan(
    {
      tag: "b3240",
      sourceDirectory: "/tmp/alri/source",
      buildDirectory: "/tmp/alri/build",
      platform: "linux",
      architecture: "x64",
      backend: "rocm",
    },
    ggmlExamplesDialect,
  );

  assert.ok(llama.configureCommand.arguments.includes("-DLLAMA_CUDA=ON"));
  assert.ok(llama.configureCommand.arguments.includes("-DLLAMA_NATIVE=OFF"));
  assert.ok(
    llama.configureCommand.arguments.includes("-DLLAMA_BUILD_EXAMPLES=ON"),
  );
  assert.ok(
    !llama.configureCommand.arguments.some((argument) =>
      argument.startsWith("-DLLAMA_BUILD_TOOLS="),
    ),
  );
  assert.ok(ggml.configureCommand.arguments.includes("-DGGML_HIPBLAS=ON"));
  assert.ok(
    ggml.configureCommand.arguments.includes("-DLLAMA_BUILD_EXAMPLES=ON"),
  );
});

test("rejects a backend whose detected dialect does not declare its option", () => {
  const withoutOpenVino: LlamaCppSourceBuildDialect = {
    name: "ggmlTools",
    layout: "tools",
    buildCommonDefinition: "LLAMA_BUILD_COMMON",
    buildExamplesDefinition: "LLAMA_BUILD_EXAMPLES",
    buildServerDefinition: "LLAMA_BUILD_SERVER",
    buildTestsDefinition: "LLAMA_BUILD_TESTS",
    buildToolsDefinition: "LLAMA_BUILD_TOOLS",
    backendDefinitions: {
      native: "GGML_NATIVE",
      opencl: "GGML_OPENCL",
    },
  };

  assert.throws(
    () =>
      createLlamaCppSourceBuildPlan(
        {
          tag: "b5269",
          sourceDirectory: "/tmp/alri/source",
          buildDirectory: "/tmp/alri/build",
          platform: "linux",
          architecture: "x64",
          backend: "openvino",
        },
        withoutOpenVino,
      ),
    /does not declare a supported openvino backend option/u,
  );
});

test("rejects unsafe tags, managed overrides, and unsupported targets", () => {
  const base = {
    tag: "b10250",
    sourceDirectory: "/tmp/alri/source",
    buildDirectory: "/tmp/alri/build",
    platform: "linux" as const,
    architecture: "x64" as const,
    backend: "cpu" as const,
  };

  assert.throws(
    () => createLlamaCppSourceBuildPlan({ ...base, tag: "--upload-pack" }),
    /canonical exact b-tag/u,
  );
  assert.throws(
    () => createLlamaCppSourceBuildPlan({ ...base, tag: "release candidate" }),
    /canonical exact b-tag/u,
  );
  assert.throws(
    () => createLlamaCppSourceBuildPlan({ ...base, tag: "b3142" }),
    /b3143 or newer/u,
  );
  assert.throws(
    () => createLlamaCppSourceBuildPlan({ ...base, tag: "b03143" }),
    /canonical exact b-tag/u,
  );
  assert.throws(
    () =>
      createLlamaCppSourceBuildPlan({
        ...base,
        cmakeDefinitions: { GGML_CUDA: true },
      }),
    /managed by ALRI/u,
  );
  for (const managedDefinition of [
    "GGML_HIPBLAS",
    "LLAMA_BUILD_COMMON",
    "LLAMA_CUDA",
    "LLAMA_HIPBLAS",
    "LLAMA_NATIVE",
  ]) {
    assert.throws(
      () =>
        createLlamaCppSourceBuildPlan({
          ...base,
          cmakeDefinitions: { [managedDefinition]: true },
        }),
      /managed by ALRI/u,
    );
  }
  assert.throws(
    () =>
      createLlamaCppSourceBuildPlan({
        ...base,
        platform: "darwin",
        architecture: "x64",
        backend: "cuda",
      }),
    /not supported/u,
  );
});
