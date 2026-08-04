import assert from "node:assert/strict";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import type { RuntimeBackend } from "../src/domain/runtime.js";
import { resolveLlamaCppArtifacts } from "../src/runtime/llamaCpp/llamaCppArtifactResolver.js";
import type {
  LlamaCppArtifactTarget,
  LlamaCppRelease,
  LlamaCppReleaseAsset,
  LlamaCppResolvedBackend,
} from "../src/runtime/llamaCpp/llamaCppTypes.js";

interface MatrixCase {
  readonly name: string;
  readonly target: LlamaCppArtifactTarget;
  readonly expectedBackend: LlamaCppResolvedBackend;
  readonly expectedAsset: string;
}

const release = releaseFixture();

const matrixCases: readonly MatrixCase[] = [
  {
    name: "macOS arm64 auto uses Metal",
    target: target("darwin", "arm64", "auto"),
    expectedBackend: "metal",
    expectedAsset: "llama-b9637-bin-macos-arm64.tar.gz",
  },
  {
    name: "macOS x64 auto uses CPU",
    target: target("darwin", "x64", "auto"),
    expectedBackend: "cpu",
    expectedAsset: "llama-b9637-bin-macos-x64.tar.gz",
  },
  {
    name: "macOS arm64 explicit CPU uses the universal macOS archive",
    target: target("darwin", "arm64", "cpu"),
    expectedBackend: "cpu",
    expectedAsset: "llama-b9637-bin-macos-arm64.tar.gz",
  },
  {
    name: "Ubuntu x64 auto uses CPU",
    target: target("linux", "x64", "auto"),
    expectedBackend: "cpu",
    expectedAsset: "llama-b9637-bin-ubuntu-x64.tar.gz",
  },
  {
    name: "Ubuntu arm64 CPU",
    target: target("linux", "arm64", "cpu"),
    expectedBackend: "cpu",
    expectedAsset: "llama-b9637-bin-ubuntu-arm64.tar.gz",
  },
  {
    name: "Ubuntu s390x CPU",
    target: target("linux", "s390x", "cpu"),
    expectedBackend: "cpu",
    expectedAsset: "llama-b9637-bin-ubuntu-s390x.tar.gz",
  },
  {
    name: "Ubuntu x64 Vulkan",
    target: target("linux", "x64", "vulkan"),
    expectedBackend: "vulkan",
    expectedAsset: "llama-b9637-bin-ubuntu-vulkan-x64.tar.gz",
  },
  {
    name: "Ubuntu arm64 Vulkan",
    target: target("linux", "arm64", "vulkan"),
    expectedBackend: "vulkan",
    expectedAsset: "llama-b9637-bin-ubuntu-vulkan-arm64.tar.gz",
  },
  {
    name: "Ubuntu x64 ROCm",
    target: target("linux", "x64", "rocm"),
    expectedBackend: "rocm",
    expectedAsset: "llama-b9637-bin-ubuntu-rocm-7.2-x64.tar.gz",
  },
  {
    name: "Ubuntu x64 OpenVINO",
    target: target("linux", "x64", "openvino"),
    expectedBackend: "openvino",
    expectedAsset: "llama-b9637-bin-ubuntu-openvino-2026.0-x64.tar.gz",
  },
  {
    name: "Ubuntu x64 SYCL chooses FP32 deterministically",
    target: target("linux", "x64", "sycl"),
    expectedBackend: "sycl",
    expectedAsset: "llama-b9637-bin-ubuntu-sycl-fp32-x64.tar.gz",
  },
  {
    name: "Windows x64 auto uses CPU",
    target: target("win32", "x64", "auto"),
    expectedBackend: "cpu",
    expectedAsset: "llama-b9637-bin-win-cpu-x64.zip",
  },
  {
    name: "Windows arm64 CPU",
    target: target("win32", "arm64", "cpu"),
    expectedBackend: "cpu",
    expectedAsset: "llama-b9637-bin-win-cpu-arm64.zip",
  },
  {
    name: "Windows x64 Vulkan",
    target: target("win32", "x64", "vulkan"),
    expectedBackend: "vulkan",
    expectedAsset: "llama-b9637-bin-win-vulkan-x64.zip",
  },
  {
    name: "Windows x64 OpenVINO",
    target: target("win32", "x64", "openvino"),
    expectedBackend: "openvino",
    expectedAsset: "llama-b9637-bin-win-openvino-2026.0-x64.zip",
  },
  {
    name: "Windows x64 SYCL",
    target: target("win32", "x64", "sycl"),
    expectedBackend: "sycl",
    expectedAsset: "llama-b9637-bin-win-sycl-x64.zip",
  },
  {
    name: "Windows x64 HIP",
    target: target("win32", "x64", "hip"),
    expectedBackend: "hip",
    expectedAsset: "llama-b9637-bin-win-hip-radeon-x64.zip",
  },
  {
    name: "Windows arm64 OpenCL selects Adreno",
    target: target("win32", "arm64", "opencl"),
    expectedBackend: "opencl",
    expectedAsset: "llama-b9637-bin-win-opencl-adreno-arm64.zip",
  },
];

for (const matrixCase of matrixCases) {
  test(matrixCase.name, () => {
    const result = resolveLlamaCppArtifacts(release, matrixCase.target);

    assert.equal(result.resolvedBackend, matrixCase.expectedBackend);
    assert.equal(result.primaryArtifact.name, matrixCase.expectedAsset);
    assert.deepEqual(result.sidecarArtifacts, []);
  });
}

test("Windows CUDA selects the conservative version and matching cudart sidecar", () => {
  const result = resolveLlamaCppArtifacts(
    release,
    target("win32", "x64", "cuda"),
  );

  assert.equal(
    result.primaryArtifact.name,
    "llama-b9637-bin-win-cuda-12.4-x64.zip",
  );
  assert.deepEqual(
    result.sidecarArtifacts.map((asset) => asset.name),
    ["cudart-llama-bin-win-cuda-12.4-x64.zip"],
  );
});

test("Windows CUDA honors an exact requested version", () => {
  const result = resolveLlamaCppArtifacts(release, {
    ...target("win32", "x64", "cuda"),
    cudaVersion: "13.3",
  });

  assert.equal(
    result.primaryArtifact.name,
    "llama-b9637-bin-win-cuda-13.3-x64.zip",
  );
  assert.equal(
    result.sidecarArtifacts[0]?.name,
    "cudart-llama-bin-win-cuda-13.3-x64.zip",
  );
});

test("Ubuntu SYCL supports the explicit FP16 release variant", () => {
  const result = resolveLlamaCppArtifacts(release, {
    ...target("linux", "x64", "sycl"),
    syclPrecision: "fp16",
  });

  assert.equal(
    result.primaryArtifact.name,
    "llama-b9637-bin-ubuntu-sycl-fp16-x64.tar.gz",
  );
});

test("Windows CUDA fails when the selected version has no matching cudart", () => {
  const incompleteRelease: LlamaCppRelease = {
    ...release,
    assets: release.assets.filter(
      (asset) =>
        asset.name !== "cudart-llama-bin-win-cuda-13.3-x64.zip",
    ),
  };

  assert.throws(
    () =>
      resolveLlamaCppArtifacts(incompleteRelease, {
        ...target("win32", "x64", "cuda"),
        cudaVersion: "13.3",
      }),
    (error: unknown) => {
      assert.ok(error instanceof AlriError);
      assert.equal(error.code, "runtimeInstallFailed");
      assert.match(error.message, /cudart-llama-bin-win-cuda-13\.3/u);
      return true;
    },
  );
});

test("unsupported platform, architecture, and backend combinations are explicit", () => {
  const unsupportedTargets = [
    target("darwin", "x64", "metal"),
    target("linux", "arm64", "rocm"),
    target("linux", "x64", "cuda"),
    target("win32", "arm64", "cuda"),
    target("freebsd", "x64", "cpu"),
  ];

  for (const unsupported of unsupportedTargets) {
    assert.throws(
      () => resolveLlamaCppArtifacts(release, unsupported),
      (error: unknown) => {
        assert.ok(error instanceof AlriError);
        assert.equal(error.code, "unsupportedPlatform");
        assert.match(error.message, /does not publish/u);
        return true;
      },
    );
  }
});

function target(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  backend: RuntimeBackend,
): LlamaCppArtifactTarget {
  return { platform, architecture, backend };
}

function releaseFixture(): LlamaCppRelease {
  const names = [
    "llama-b9637-bin-win-vulkan-x64.zip",
    "llama-b9637-bin-win-sycl-x64.zip",
    "llama-b9637-bin-win-openvino-2026.0-x64.zip",
    "llama-b9637-bin-win-opencl-adreno-arm64.zip",
    "llama-b9637-bin-win-hip-radeon-x64.zip",
    "llama-b9637-bin-win-cuda-13.3-x64.zip",
    "llama-b9637-bin-win-cuda-12.4-x64.zip",
    "llama-b9637-bin-win-cpu-x64.zip",
    "llama-b9637-bin-win-cpu-arm64.zip",
    "llama-b9637-bin-ubuntu-x64.tar.gz",
    "llama-b9637-bin-ubuntu-vulkan-x64.tar.gz",
    "llama-b9637-bin-ubuntu-vulkan-arm64.tar.gz",
    "llama-b9637-bin-ubuntu-sycl-fp32-x64.tar.gz",
    "llama-b9637-bin-ubuntu-sycl-fp16-x64.tar.gz",
    "llama-b9637-bin-ubuntu-s390x.tar.gz",
    "llama-b9637-bin-ubuntu-rocm-7.2-x64.tar.gz",
    "llama-b9637-bin-ubuntu-openvino-2026.0-x64.tar.gz",
    "llama-b9637-bin-ubuntu-arm64.tar.gz",
    "llama-b9637-bin-macos-x64.tar.gz",
    "llama-b9637-bin-macos-arm64.tar.gz",
    "cudart-llama-bin-win-cuda-13.3-x64.zip",
    "cudart-llama-bin-win-cuda-12.4-x64.zip",
  ];

  return {
    tag: "b9637",
    url: "https://github.com/ggml-org/llama.cpp/releases/tag/b9637",
    publishedAt: "2026-06-14T18:50:23Z",
    isDraft: false,
    isPrerelease: false,
    assets: names.map(createAsset),
  };
}

function createAsset(name: string, index: number): LlamaCppReleaseAsset {
  const digestCharacter = (index % 10).toString();
  return {
    name,
    url: `https://github.com/ggml-org/llama.cpp/releases/download/b9637/${name}`,
    size: index + 1,
    digest: `sha256:${digestCharacter.repeat(64)}`,
  };
}
