import assert from "node:assert/strict";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import {
  LlamaCppAutoBackendSelector,
  type LlamaCppBackendCommandProbe,
  type LlamaCppBackendCommandProbeResult,
} from "../src/runtime/llamaCpp/llamaCppAutoBackendSelector.js";

type ProbeBehavior =
  | boolean
  | Error
  | LlamaCppBackendCommandProbeResult;

class FakeCommandProbe implements LlamaCppBackendCommandProbe {
  public readonly calls: Array<{
    readonly executable: string;
    readonly arguments: readonly string[] | undefined;
  }> = [];

  public constructor(
    private readonly behaviors: Readonly<Record<string, ProbeBehavior>> = {},
  ) {}

  public async probe(
    executable: string,
    arguments_?: readonly string[],
  ): Promise<LlamaCppBackendCommandProbeResult> {
    this.calls.push({ executable, arguments: arguments_ });
    const behavior = this.behaviors[executable] ?? false;
    if (behavior instanceof Error) {
      throw behavior;
    }
    return typeof behavior === "boolean"
      ? { available: behavior }
      : behavior;
  }
}

test("uses fixed conservative defaults for macOS without probing", async () => {
  for (const [architecture, backend, reason] of [
    ["arm64", "metal", "darwinArm64MetalDefault"],
    ["x64", "cpu", "darwinX64CpuDefault"],
  ] as const) {
    for (const mode of ["prebuilt", "source"] as const) {
      const probe = new FakeCommandProbe({
        "nvidia-smi": true,
        vulkaninfo: true,
      });
      const selector = new LlamaCppAutoBackendSelector(probe, {
        platform: "darwin",
        architecture,
      });

      const selection = await selector.select({ mode });

      assert.equal(selection.backend, backend);
      assert.equal(selection.reason, reason);
      assert.deepEqual(selection.probes, []);
      assert.deepEqual(probe.calls, []);
    }
  }
});

test("prioritizes CUDA then Vulkan for Windows x64 prebuilt", async () => {
  const cudaProbe = new FakeCommandProbe({
    "nvidia-smi": true,
    vulkaninfo: true,
  });
  const cuda = await select(cudaProbe, "win32", "x64", "prebuilt");
  assert.equal(cuda.backend, "cuda");
  assert.equal(cuda.reason, "prebuiltCudaDetected");
  assert.deepEqual(
    cudaProbe.calls,
    [
      {
        executable: "nvidia-smi",
        arguments: ["--query-gpu=name", "--format=csv,noheader"],
      },
      { executable: "vulkaninfo", arguments: ["--summary"] },
    ],
  );

  const vulkan = await select(
    new FakeCommandProbe({ vulkaninfo: true }),
    "win32",
    "x64",
    "prebuilt",
  );
  assert.equal(vulkan.backend, "vulkan");

  const cpu = await select(
    new FakeCommandProbe(),
    "win32",
    "x64",
    "prebuilt",
  );
  assert.equal(cpu.backend, "cpu");
});

test("prioritizes ROCm then Vulkan for Linux x64 prebuilt", async () => {
  const rocm = await select(
    new FakeCommandProbe({ rocminfo: true, vulkaninfo: true }),
    "linux",
    "x64",
    "prebuilt",
  );
  assert.equal(rocm.backend, "rocm");
  assert.equal(rocm.reason, "prebuiltRocmDetected");

  const vulkan = await select(
    new FakeCommandProbe({ vulkaninfo: true }),
    "linux",
    "x64",
    "prebuilt",
  );
  assert.equal(vulkan.backend, "vulkan");

  const cpu = await select(
    new FakeCommandProbe(),
    "linux",
    "x64",
    "prebuilt",
  );
  assert.equal(cpu.backend, "cpu");
});

test("uses Vulkan or CPU for Linux arm64 and CPU-only targets", async () => {
  const armVulkan = await select(
    new FakeCommandProbe({ vulkaninfo: true }),
    "linux",
    "arm64",
    "prebuilt",
  );
  assert.equal(armVulkan.backend, "vulkan");

  const armCpu = await select(
    new FakeCommandProbe(),
    "linux",
    "arm64",
    "prebuilt",
  );
  assert.equal(armCpu.backend, "cpu");

  for (const [platform, architecture] of [
    ["linux", "s390x"],
    ["win32", "arm64"],
  ] as const) {
    const probe = new FakeCommandProbe({ vulkaninfo: true });
    const result = await select(
      probe,
      platform,
      architecture,
      "prebuilt",
    );
    assert.equal(result.backend, "cpu");
    assert.equal(result.reason, "cpuOnlyTarget");
    assert.deepEqual(probe.calls, []);
  }
});

test("requires a complete CUDA source toolchain and gives it priority", async () => {
  const probe = new FakeCommandProbe({
    "nvidia-smi": true,
    nvcc: true,
    rocminfo: true,
    hipcc: true,
    vulkaninfo: true,
  });
  const selection = await select(probe, "linux", "x64", "source");

  assert.equal(selection.backend, "cuda");
  assert.equal(selection.reason, "sourceCudaToolchainDetected");
  assert.deepEqual(
    probe.calls.map((call) => call.executable),
    ["nvidia-smi", "nvcc", "rocminfo", "hipcc", "vulkaninfo"],
  );

  const windowsCuda = await select(
    new FakeCommandProbe({
      "nvidia-smi": true,
      nvcc: true,
      vulkaninfo: true,
    }),
    "win32",
    "x64",
    "source",
  );
  assert.equal(windowsCuda.backend, "cuda");

  const incompleteCuda = await select(
    new FakeCommandProbe({ "nvidia-smi": true, vulkaninfo: true }),
    "win32",
    "x64",
    "source",
  );
  assert.equal(incompleteCuda.backend, "vulkan");
});

test("uses a complete Linux ROCm source toolchain after incomplete CUDA", async () => {
  const selection = await select(
    new FakeCommandProbe({
      "nvidia-smi": true,
      rocminfo: true,
      hipcc: true,
      vulkaninfo: true,
    }),
    "linux",
    "x64",
    "source",
  );

  assert.equal(selection.backend, "rocm");
  assert.equal(selection.reason, "sourceRocmToolchainDetected");
});

test("checks source planner support before probing Vulkan", async () => {
  const armProbe = new FakeCommandProbe({
    "nvidia-smi": true,
    nvcc: true,
    vulkaninfo: true,
  });
  const arm = await select(armProbe, "linux", "arm64", "source");
  assert.equal(arm.backend, "vulkan");
  assert.deepEqual(
    armProbe.calls.map((call) => call.executable),
    ["vulkaninfo"],
  );

  const windowsArm = await select(
    new FakeCommandProbe({ vulkaninfo: true }),
    "win32",
    "arm64",
    "source",
  );
  assert.equal(windowsArm.backend, "vulkan");

  const s390Probe = new FakeCommandProbe({ vulkaninfo: true });
  const s390 = await select(s390Probe, "linux", "s390x", "source");
  assert.equal(s390.backend, "cpu");
  assert.deepEqual(s390Probe.calls, []);
});

test("continues conservatively after an individual probe fails", async () => {
  const selection = await select(
    new FakeCommandProbe({
      "nvidia-smi": new Error("driver probe crashed\nwith details"),
      vulkaninfo: {
        available: true,
        versionOutput: "Vulkan Instance Version: 1.3\nignored",
      },
    }),
    "win32",
    "x64",
    "prebuilt",
  );

  assert.equal(selection.backend, "vulkan");
  assert.equal(selection.probes[0]?.status, "failed");
  assert.equal(
    selection.probes[0]?.failureMessage,
    "driver probe crashed with details",
  );
  assert.equal(
    selection.probes[1]?.versionOutput,
    "Vulkan Instance Version: 1.3 ignored",
  );
});

test("starts independent probes concurrently", async () => {
  const started: string[] = [];
  const resolvers = new Map<
    string,
    (result: LlamaCppBackendCommandProbeResult) => void
  >();
  const commandProbe: LlamaCppBackendCommandProbe = {
    probe: async (executable) => {
      started.push(executable);
      return await new Promise<LlamaCppBackendCommandProbeResult>((resolve) => {
        resolvers.set(executable, resolve);
      });
    },
  };
  const selector = new LlamaCppAutoBackendSelector(commandProbe, {
    platform: "win32",
    architecture: "x64",
  });

  const selectionPromise = selector.select({ mode: "prebuilt" });
  await Promise.resolve();
  assert.deepEqual(started, ["nvidia-smi", "vulkaninfo"]);
  resolvers.get("nvidia-smi")?.({ available: false });
  resolvers.get("vulkaninfo")?.({ available: true });

  assert.equal((await selectionPromise).backend, "vulkan");
});

test("fails closed for unsupported hosts before probing", async () => {
  for (const [platform, architecture] of [
    ["freebsd", "x64"],
    ["linux", "ppc64"],
    ["win32", "ia32"],
  ] as const) {
    const probe = new FakeCommandProbe({ vulkaninfo: true });
    const selector = new LlamaCppAutoBackendSelector(probe, {
      platform,
      architecture,
    });
    await assert.rejects(
      selector.select({ mode: "prebuilt" }),
      (error: unknown) =>
        error instanceof AlriError && error.code === "unsupportedPlatform",
    );
    assert.deepEqual(probe.calls, []);
  }
});

test("rejects explicit backends and invalid modes outside selector responsibility", async () => {
  const probe = new FakeCommandProbe({ "nvidia-smi": true });
  const selector = new LlamaCppAutoBackendSelector(probe, {
    platform: "win32",
    architecture: "x64",
  });

  for (const request of [
    { mode: "prebuilt", backend: "cuda" },
    { mode: "binary" },
  ]) {
    await assert.rejects(
      selector.select(
        request as unknown as { readonly mode: "prebuilt" | "source" },
      ),
      (error: unknown) =>
        error instanceof AlriError &&
        error.code === "invalidArguments" &&
        error.hint?.includes("explicit backends bypass") === true,
    );
  }
  assert.deepEqual(probe.calls, []);
});

async function select(
  commandProbe: LlamaCppBackendCommandProbe,
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  mode: "prebuilt" | "source",
) {
  return await new LlamaCppAutoBackendSelector(commandProbe, {
    platform,
    architecture,
  }).select({ mode });
}
