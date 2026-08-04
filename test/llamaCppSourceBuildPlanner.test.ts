import assert from "node:assert/strict";
import test from "node:test";

import { createLlamaCppSourceBuildPlan } from "../src/runtime/llamaCpp/llamaCppSourceBuildPlanner.js";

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
    /safe exact git tag/u,
  );
  assert.throws(
    () => createLlamaCppSourceBuildPlan({ ...base, tag: "release candidate" }),
    /safe exact git tag/u,
  );
  assert.throws(
    () =>
      createLlamaCppSourceBuildPlan({
        ...base,
        cmakeDefinitions: { GGML_CUDA: true },
      }),
    /managed by ALRI/u,
  );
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
