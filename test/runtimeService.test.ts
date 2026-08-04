import assert from "node:assert/strict";
import test from "node:test";

import { RuntimeService } from "../src/api/runtimeService.js";
import type {
  AlriProgressEvent,
  AlriRuntimeInstallRequest,
  AlriRuntimeName,
} from "../src/api/alri.js";
import { AlriError } from "../src/domain/errors.js";
import type { RuntimeInstallManifest } from "../src/domain/installation.js";
import type { RuntimeBackend, RuntimeName } from "../src/domain/runtime.js";
import type { ManagedPythonRuntimeInstallRequest } from "../src/application/pythonRuntimeManager.js";
import type { InstalledRuntime } from "../src/infrastructure/runtimeInstallationStore.js";
import type {
  LlamaCppExistingInstallationVerificationRequest,
  LlamaCppInstallRequest,
} from "../src/runtime/llamaCpp/llamaCppInstaller.js";
import type {
  LlamaCppAutoBackend,
  LlamaCppAutoBackendSelectionRequest,
} from "../src/runtime/llamaCpp/llamaCppAutoBackendSelector.js";
import type { LlamaCppSourceInstallRequest } from "../src/runtime/llamaCpp/llamaCppSourceInstaller.js";

test("resolves a public prebuilt auto backend before invoking the installer", async () => {
  const explanation = "Selected Vulkan from the public runtime API test.";
  const harness = createHarness({
    selectionBackend: "vulkan",
    selectionExplanation: explanation,
  });
  const controller = new AbortController();
  const progressEvents: AlriProgressEvent[] = [];
  const onProgress = (event: AlriProgressEvent): void => {
    progressEvents.push(event);
  };

  const result = await harness.service.ensure({
    runtime: "llama.cpp",
    version: "b10250",
    backend: "auto",
    reinstall: true,
    signal: controller.signal,
    onProgress,
  });

  assert.deepEqual(result, harness.prebuiltInstallation);
  assert.notStrictEqual(result, harness.prebuiltInstallation);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.manifest), true);
  assert.deepEqual(harness.selectionRequests, [{ mode: "prebuilt" }]);
  assert.deepEqual(harness.prebuiltRequests, [
    {
      version: "b10250",
      backend: "vulkan",
      reinstall: true,
      signal: controller.signal,
      onProgress,
    },
  ]);
  assert.deepEqual(progressEvents, [
    { stage: "resolve", message: explanation },
  ]);
});

test("bypasses automatic selection for explicit llama.cpp backends", async () => {
  const harness = createHarness();

  await harness.service.ensure({
    runtime: "llama.cpp",
    backend: "metal",
  });
  await harness.service.ensure({
    runtime: "llama.cpp",
    source: true,
    version: "b10250",
    backend: "cpu",
  });

  assert.deepEqual(harness.selectionRequests, []);
  assert.equal(harness.prebuiltRequests[0]?.backend, "metal");
  assert.equal(harness.sourceRequests[0]?.backend, "cpu");
});

test("maps source auto options and rejects latest before selecting or installing", async () => {
  const explanation = "Selected ROCm toolchain from the public runtime API test.";
  const harness = createHarness({
    selectionBackend: "rocm",
    selectionExplanation: explanation,
  });
  const controller = new AbortController();
  const progressEvents: AlriProgressEvent[] = [];
  const onProgress = (event: AlriProgressEvent): void => {
    progressEvents.push(event);
  };
  const cmakeDefinitions = {
    GGML_NATIVE: false,
    GGML_SCHED_MAX_COPIES: 8,
    CMAKE_BUILD_TYPE: "Release",
  } as const;

  const result = await harness.service.ensure({
    runtime: "llama.cpp",
    source: true,
    version: "b10250",
    backend: "auto",
    jobs: 3,
    syclPrecision: "fp16",
    nativeOptimization: true,
    cmakeDefinitions,
    gitExecutable: "/usr/bin/git",
    cmakeExecutable: "/usr/bin/cmake",
    buildTimeoutMilliseconds: 123_000,
    reinstall: true,
    signal: controller.signal,
    onProgress,
  });

  assert.deepEqual(result, harness.sourceInstallation);
  assert.deepEqual(harness.selectionRequests, [{ mode: "source" }]);
  assert.deepEqual(harness.sourceRequests, [
    {
      tag: "b10250",
      backend: "rocm",
      jobs: 3,
      syclPrecision: "fp16",
      nativeOptimization: true,
      cmakeDefinitions,
      gitExecutable: "/usr/bin/git",
      cmakeExecutable: "/usr/bin/cmake",
      buildTimeoutMilliseconds: 123_000,
      reinstall: true,
      signal: controller.signal,
      onProgress,
    },
  ]);
  assert.deepEqual(progressEvents, [
    { stage: "resolve", message: explanation },
  ]);

  await assert.rejects(
    harness.service.ensure({
      runtime: "llama.cpp",
      source: true,
      version: "latest",
      backend: "auto",
    }),
    (error: unknown) =>
      error instanceof AlriError && error.code === "invalidArguments",
  );
  assert.equal(harness.selectionRequests.length, 1);
  assert.equal(harness.sourceRequests.length, 1);
});

test("maps Python runtime version, executable, reinstall, and signal", async () => {
  const harness = createHarness();
  const controller = new AbortController();
  const progressEvents: AlriProgressEvent[] = [];

  const result = await harness.service.install({
    runtime: "vllm",
    version: "0.26.0",
    pythonExecutablePath: "/usr/bin/python3",
    reinstall: true,
    signal: controller.signal,
    onProgress: (event) => progressEvents.push(event),
  });

  assert.deepEqual(result, {
    directory: harness.pythonInstallation.directory,
    manifest: harness.pythonInstallation.manifest,
  });
  assert.equal(Object.hasOwn(result, "reused"), false);
  assert.deepEqual(harness.pythonRequests, [
    {
      runtime: "vllm",
      packageVersion: "0.26.0",
      pythonExecutablePath: "/usr/bin/python3",
      reinstall: true,
      signal: controller.signal,
    },
  ]);
  assert.deepEqual(progressEvents, [
    {
      stage: "resolve",
      message: "Resolving vLLM for the current host.",
    },
    {
      stage: "activate",
      message: "vLLM is installed and selected.",
    },
  ]);
  assert.deepEqual(harness.selectionRequests, []);
});

test("delegates runtime listing and selected-installation lookup", async () => {
  const listedInstallations = [
    createInstallation("llama.cpp", "b10250", "vulkan"),
    createInstallation("vllm", "0.26.0", "cuda"),
  ];
  const selectedInstallation = listedInstallations[1];
  assert.ok(selectedInstallation);
  const harness = createHarness({
    listedInstallations,
    selectedInstallation,
  });

  assert.deepEqual(await harness.service.list(), listedInstallations);
  assert.deepEqual(
    await harness.service.list("vllm"),
    listedInstallations,
  );
  assert.deepEqual(
    await harness.service.getSelected("vllm"),
    selectedInstallation,
  );
  assert.deepEqual(harness.listRequests, [undefined, "vllm"]);
  assert.deepEqual(harness.selectedRequests, ["vllm"]);
});

test("ensure reuses a compatible selected llama.cpp runtime without network installation", async () => {
  const selectedInstallation = createInstallation(
    "llama.cpp",
    "b10250",
    "cpu",
  );
  const harness = createHarness({ selectedInstallation });
  const progressEvents: AlriProgressEvent[] = [];

  const result = await harness.service.ensure({
    runtime: "llama.cpp",
    backend: "auto",
    onProgress: (event) => progressEvents.push(event),
  });

  assert.deepEqual(result, selectedInstallation);
  assert.deepEqual(harness.selectedRequests, ["llama.cpp"]);
  assert.deepEqual(harness.selectionRequests, []);
  assert.deepEqual(harness.prebuiltRequests, []);
  assert.deepEqual(harness.verificationRequests, [
    { installation: selectedInstallation, request: {} },
  ]);
  assert.deepEqual(progressEvents, [
    {
      stage: "verify",
      message: "Verifying selected llama.cpp b10250.",
    },
    {
      stage: "activate",
      message: "Using selected llama.cpp b10250 (cpu).",
    },
  ]);
});

test("implicit latest ensure does not reuse a llama.cpp below the managed serve floor", async () => {
  const harness = createHarness({
    selectedInstallation: createInstallation("llama.cpp", "b3143", "cpu"),
    selectionBackend: "cpu",
  });

  const result = await harness.service.ensure({ runtime: "llama.cpp" });

  assert.deepEqual(result, harness.prebuiltInstallation);
  assert.deepEqual(harness.selectedRequests, ["llama.cpp"]);
  assert.deepEqual(harness.selectionRequests, [{ mode: "prebuilt" }]);
  assert.equal(harness.prebuiltRequests.length, 1);
});

test("repairs a selected llama.cpp installation that fails executable verification", async () => {
  const selectedInstallation = createInstallation(
    "llama.cpp",
    "b10250",
    "cpu",
  );
  const harness = createHarness({
    selectedInstallation,
    selectionBackend: "cpu",
    verificationError: new AlriError("missing llama-server", {
      code: "stateInvalid",
    }),
  });

  const result = await harness.service.ensure({ runtime: "llama.cpp" });

  assert.deepEqual(result, harness.prebuiltInstallation);
  assert.deepEqual(harness.verificationRequests, [
    { installation: selectedInstallation, request: {} },
  ]);
  assert.deepEqual(harness.selectionRequests, [{ mode: "prebuilt" }]);
  assert.deepEqual(harness.prebuiltRequests, [
    { backend: "cpu", reinstall: true },
  ]);
});

test("does not turn selected-installation cancellation into a reinstall", async () => {
  const cancellation = new AlriError("cancelled", { code: "cancelled" });
  const harness = createHarness({
    selectedInstallation: createInstallation(
      "llama.cpp",
      "b10250",
      "cpu",
    ),
    verificationError: cancellation,
  });

  await assert.rejects(
    harness.service.ensure({ runtime: "llama.cpp" }),
    (error: unknown) => error === cancellation,
  );
  assert.deepEqual(harness.prebuiltRequests, []);
  assert.deepEqual(harness.selectionRequests, []);
});

test("rejects malformed public requests and runtime path traversal before delegation", async () => {
  const harness = createHarness();
  const invalidRequests: readonly unknown[] = [
    null,
    { runtime: "vllm", backend: "cpu" },
    { runtime: "llama.cpp", source: true },
    { runtime: "llama.cpp", typoBackend: "cuda" },
  ];

  for (const request of invalidRequests) {
    await assert.rejects(
      harness.service.ensure(request as AlriRuntimeInstallRequest),
      (error: unknown) =>
        error instanceof AlriError &&
        (error.code === "invalidArguments" ||
          error.code === "unsupportedRuntime"),
    );
  }
  const inheritedReinstall = Object.assign(
    Object.create({ reinstall: true }) as Record<string, unknown>,
    { runtime: "llama.cpp" },
  );
  await assert.rejects(
    harness.service.ensure(
      inheritedReinstall as unknown as AlriRuntimeInstallRequest,
    ),
    (error: unknown) =>
      error instanceof AlriError && error.code === "invalidArguments",
  );
  await assert.rejects(
    harness.service.list("../models" as AlriRuntimeName),
    (error: unknown) =>
      error instanceof AlriError && error.code === "unsupportedRuntime",
  );
  await assert.rejects(
    harness.service.getSelected("unknown" as AlriRuntimeName),
    (error: unknown) =>
      error instanceof AlriError && error.code === "unsupportedRuntime",
  );

  assert.deepEqual(harness.prebuiltRequests, []);
  assert.deepEqual(harness.sourceRequests, []);
  assert.deepEqual(harness.pythonRequests, []);
  assert.deepEqual(harness.listRequests, []);
  assert.deepEqual(harness.selectedRequests, []);
});

interface HarnessOptions {
  readonly selectionBackend?: LlamaCppAutoBackend;
  readonly selectionExplanation?: string;
  readonly listedInstallations?: readonly InstalledRuntime[];
  readonly selectedInstallation?: InstalledRuntime;
  readonly verificationError?: unknown;
}

function createHarness(options: HarnessOptions = {}) {
  const prebuiltRequests: LlamaCppInstallRequest[] = [];
  const sourceRequests: LlamaCppSourceInstallRequest[] = [];
  const pythonRequests: ManagedPythonRuntimeInstallRequest[] = [];
  const selectionRequests: LlamaCppAutoBackendSelectionRequest[] = [];
  const listRequests: (RuntimeName | undefined)[] = [];
  const selectedRequests: RuntimeName[] = [];
  const verificationRequests: Array<{
    readonly installation: InstalledRuntime;
    readonly request: LlamaCppExistingInstallationVerificationRequest;
  }> = [];
  const prebuiltInstallation = createInstallation(
    "llama.cpp",
    "b10250",
    "vulkan",
  );
  const sourceInstallation = createInstallation(
    "llama.cpp",
    "b10250",
    "rocm",
  );
  const pythonInstallation = {
    ...createInstallation("vllm", "0.26.0", "cuda"),
    reused: false,
  };
  const listedInstallations = options.listedInstallations ?? [];

  const service = new RuntimeService({
    llamaCppInstaller: {
      install: async (request = {}) => {
        prebuiltRequests.push(request);
        return prebuiltInstallation;
      },
      verifyExistingInstallation: async (installation, request = {}) => {
        verificationRequests.push({ installation, request });
        if (options.verificationError !== undefined) {
          throw options.verificationError;
        }
      },
    },
    llamaCppSourceInstaller: {
      install: async (request) => {
        sourceRequests.push(request);
        return sourceInstallation;
      },
    },
    pythonRuntimeManager: {
      install: async (request) => {
        pythonRequests.push(request);
        return pythonInstallation;
      },
    },
    installationStore: {
      list: async (runtime) => {
        listRequests.push(runtime);
        return listedInstallations;
      },
      getSelected: async (runtime) => {
        selectedRequests.push(runtime);
        return options.selectedInstallation;
      },
    },
    llamaCppAutoBackendSelector: {
      select: async (request) => {
        selectionRequests.push(request);
        return {
          mode: request.mode,
          platform: "linux",
          architecture: "x64",
          backend: options.selectionBackend ?? "vulkan",
          reason: "vulkanDetected",
          explanation:
            options.selectionExplanation ??
            "Selected Vulkan from the runtime service harness.",
          probes: [],
        };
      },
    },
  });

  return {
    service,
    prebuiltRequests,
    sourceRequests,
    pythonRequests,
    selectionRequests,
    listRequests,
    selectedRequests,
    verificationRequests,
    prebuiltInstallation,
    sourceInstallation,
    pythonInstallation,
  };
}

function createInstallation(
  runtime: AlriRuntimeName,
  version: string,
  backend: Exclude<RuntimeBackend, "auto">,
): InstalledRuntime {
  return {
    directory: `/managed/runtimes/${runtime}/${version}/${backend}`,
    manifest: createManifest(runtime, version, backend),
  };
}

function createManifest(
  runtime: AlriRuntimeName,
  version: string,
  backend: Exclude<RuntimeBackend, "auto">,
): RuntimeInstallManifest {
  return {
    schemaVersion: 1,
    installId: `${runtime}@${version}/test`,
    runtime,
    version,
    backend,
    platform: process.platform,
    architecture: process.arch,
    executables: { server: "files/llama-server" },
    capabilities: ["server"],
    assets: [],
    installedAt: "2026-08-04T00:00:00.000Z",
    alriVersion: "0.1.0",
  };
}
