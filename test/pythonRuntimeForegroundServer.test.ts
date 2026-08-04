import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";

import {
  PythonRuntimeForegroundServer,
  type PythonRuntimeForegroundServerReady,
} from "../src/application/pythonRuntimeForegroundServer.js";
import { AlriError } from "../src/domain/errors.js";
import type { RuntimeInstallManifest } from "../src/domain/installation.js";
import type {
  HttpReadinessProbeOptions,
  HttpReadinessProbeResult,
} from "../src/infrastructure/http/readinessProbe.js";
import {
  PythonServerIdentityVerifier,
  type PythonServerIdentityRequest,
} from "../src/infrastructure/http/serverIdentityVerifier.js";
import type {
  ForegroundProcessExit,
  ForegroundProcessHandle,
} from "../src/infrastructure/process/foregroundProcess.js";
import type { ShellFreeCommandSpec } from "../src/runtime/python/pythonRuntimeTypes.js";
import {
  buildSglangServerCommand,
  type SglangServerOptions,
} from "../src/runtime/sglang/sglangServerCommand.js";
import {
  buildVllmServerCommand,
  type VllmServerOptions,
} from "../src/runtime/vllm/vllmServerCommand.js";

test("preflights, reports SGLang readiness, and returns the child exit unchanged", async () => {
  const operations: string[] = [];
  const child = createControlledChild();
  const controller = new AbortController();
  let readinessOptions: HttpReadinessProbeOptions | undefined;
  let identityRequest: PythonServerIdentityRequest | undefined;
  let readyResult: PythonRuntimeForegroundServerReady | undefined;
  const server = new PythonRuntimeForegroundServer({
    ...noOpServerDependencies,
    identityVerifier: {
      verify: async (request) => {
        operations.push("identity");
        identityRequest = request;
      },
    },
    portAvailabilityProbe: {
      assertAvailable: async (host, port) => {
        operations.push(`preflight:${host}:${port}`);
      },
    },
    foregroundProcess: {
      start: (command) => {
        operations.push(`spawn:${command.executablePath}`);
        assert.equal(
          (command as ShellFreeCommandSpec).shell,
          false,
        );
        return child.handle;
      },
    },
    readinessProbe: {
      waitForReady: async (endpoint, options) => {
        operations.push(`readiness:${String(endpoint)}`);
        readinessOptions = options;
        return {
          endpoint: String(endpoint),
          attempts: 3,
          elapsedMilliseconds: 42,
        };
      },
    },
    afterReady: async () => undefined,
  });
  const expectedExit: ForegroundProcessExit = {
    exitCode: 17,
    signal: null,
  };

  const result = await server.run({
    runtime: "sglang",
    manifest: createManifest("sglang"),
    installationDirectory: "/managed/sglang",
    model: "  meta-llama/Llama-3.1-8B-Instruct  ",
    startupTimeoutMilliseconds: 15_000,
    healthIntervalMilliseconds: 100,
    signal: controller.signal,
    onReady: (ready) => {
      operations.push("ready");
      readyResult = ready;
      child.resolveExit(expectedExit);
    },
  });

  assert.deepEqual(operations, [
    "preflight:127.0.0.1:30000",
    "spawn:/managed/sglang/venv/bin/python",
    "readiness:http://127.0.0.1:30000/health",
    "identity",
    "ready",
  ]);
  assert.equal(readinessOptions?.timeoutMilliseconds, 15_000);
  assert.equal(readinessOptions?.intervalMilliseconds, 100);
  assert.equal(readinessOptions?.signal, controller.signal);
  assert.equal(readinessOptions?.earlyExit, child.handle.exit);
  assert.equal(identityRequest?.expectedModelId, "meta-llama/Llama-3.1-8B-Instruct");
  assert.equal(identityRequest?.expectedModel, "meta-llama/Llama-3.1-8B-Instruct");
  assert.deepEqual(readyResult, {
    endpoint: "http://127.0.0.1:30000/health",
    attempts: 3,
    elapsedMilliseconds: 42,
    runtime: "sglang",
    model: "meta-llama/Llama-3.1-8B-Instruct",
    host: "127.0.0.1",
    port: 30_000,
  });
  assert.equal(result, expectedExit);
  assert.deepEqual(child.terminationSignals, []);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("maps each discriminated request to its runtime builder and explicit defaults", async () => {
  let sglangDirectory = "";
  let sglangOptions: SglangServerOptions | undefined;
  let vllmDirectory = "";
  let vllmOptions: VllmServerOptions | undefined;
  const preflights: Array<readonly [string, number]> = [];
  let currentChild = createControlledChild();
  const server = new PythonRuntimeForegroundServer({
    ...noOpServerDependencies,
    sglangCommandBuilder: (directory, options) => {
      sglangDirectory = directory;
      sglangOptions = options;
      return buildSglangServerCommand(directory, options);
    },
    vllmCommandBuilder: (directory, options) => {
      vllmDirectory = directory;
      vllmOptions = options;
      return buildVllmServerCommand(directory, options);
    },
    portAvailabilityProbe: {
      assertAvailable: async (host, port) => {
        preflights.push([host, port]);
      },
    },
    foregroundProcess: {
      start: () => currentChild.handle,
    },
    readinessProbe: {
      waitForReady: readyImmediately,
    },
    afterReady: async () => undefined,
  });
  const readyEndpoints: string[] = [];

  await server.run({
    runtime: "sglang",
    manifest: createManifest("sglang"),
    installationDirectory: "/managed/sglang",
    model: "model-s",
    host: "[::1]",
    contextLength: 8_192,
    memoryFractionStatic: 0.75,
    disableCudaGraph: true,
    tensorParallelSize: 2,
    onReady: (ready) => {
      readyEndpoints.push(ready.endpoint);
      currentChild.resolveExit({ exitCode: 0, signal: null });
    },
  });

  currentChild = createControlledChild();
  await server.run({
    runtime: "vllm",
    manifest: createManifest("vllm"),
    installationDirectory: "/managed/vllm",
    model: "model-v",
    host: "0.0.0.0",
    allowNetwork: true,
    maxModelLength: 32_768,
    gpuMemoryUtilization: 0.9,
    generationConfig: "vllm",
    onReady: (ready) => {
      readyEndpoints.push(ready.endpoint);
      currentChild.resolveExit({ exitCode: null, signal: "SIGTERM" });
    },
  });

  assert.equal(sglangDirectory, "/managed/sglang/venv");
  assert.equal(sglangOptions?.host, "[::1]");
  assert.equal(sglangOptions?.port, 30_000);
  assert.equal(sglangOptions?.contextLength, 8_192);
  assert.equal(sglangOptions?.memoryFractionStatic, 0.75);
  assert.equal(sglangOptions?.disableCudaGraph, true);
  assert.equal(sglangOptions?.tensorParallelSize, 2);
  assert.equal(vllmDirectory, "/managed/vllm/venv");
  assert.equal(vllmOptions?.host, "0.0.0.0");
  assert.equal(vllmOptions?.port, 8_000);
  assert.equal(vllmOptions?.allowNetwork, true);
  assert.equal(vllmOptions?.maxModelLength, 32_768);
  assert.equal(vllmOptions?.gpuMemoryUtilization, 0.9);
  assert.equal(vllmOptions?.generationConfig, "vllm");
  assert.deepEqual(preflights, [
    ["::1", 30_000],
    ["0.0.0.0", 8_000],
  ]);
  assert.deepEqual(readyEndpoints, [
    "http://[::1]:30000/health",
    "http://127.0.0.1:8000/health",
  ]);
});

test("rejects manifest problems before builder, preflight, or spawn", async (context) => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly manifest: RuntimeInstallManifest;
    readonly code: AlriError["code"];
  }> = [
    {
      name: "runtime mismatch",
      manifest: createManifest("vllm"),
      code: "unsupportedRuntime",
    },
    {
      name: "missing server executable",
      manifest: createManifest("sglang", null),
      code: "serverNotFound",
    },
    {
      name: "absolute server executable",
      manifest: createManifest("sglang", "/tmp/python"),
      code: "stateInvalid",
    },
    {
      name: "traversing server executable",
      manifest: createManifest("sglang", "../venv/bin/python"),
      code: "stateInvalid",
    },
    {
      name: "unexpected managed executable",
      manifest: createManifest("sglang", "custom/bin/python"),
      code: "stateInvalid",
    },
    {
      name: "wrong CUDA wheel variant",
      manifest: { ...createManifest("sglang"), variant: "cu129" },
      code: "stateInvalid",
    },
    {
      name: "missing server capability",
      manifest: { ...createManifest("sglang"), capabilities: [] },
      code: "stateInvalid",
    },
  ];

  for (const testCase of cases) {
    await context.test(testCase.name, async () => {
      let builderCount = 0;
      let preflightCount = 0;
      let spawnCount = 0;
      const server = new PythonRuntimeForegroundServer({
        ...noOpServerDependencies,
        sglangCommandBuilder: (directory, options) => {
          builderCount += 1;
          return buildSglangServerCommand(directory, options);
        },
        portAvailabilityProbe: {
          assertAvailable: async () => {
            preflightCount += 1;
          },
        },
        foregroundProcess: {
          start: () => {
            spawnCount += 1;
            return createControlledChild().handle;
          },
        },
      });

      await assert.rejects(
        server.run({
          runtime: "sglang",
          manifest: testCase.manifest,
          installationDirectory: "/managed/sglang",
          model: "model",
        }),
        (error: unknown) =>
          error instanceof AlriError && error.code === testCase.code,
      );
      assert.equal(builderCount, 0);
      assert.equal(preflightCount, 0);
      assert.equal(spawnCount, 0);
    });
  }
});

test("rejects unsafe builder results before preflight or spawn", async (context) => {
  for (const kind of ["shell", "executable", "host", "port"] as const) {
    await context.test(kind, async () => {
      let preflightCount = 0;
      let spawnCount = 0;
      const server = new PythonRuntimeForegroundServer({
        ...noOpServerDependencies,
        sglangCommandBuilder: (directory, options) => {
          const command = buildSglangServerCommand(directory, options);
          if (kind === "shell") {
            return {
              ...command,
              shell: true,
            } as unknown as ShellFreeCommandSpec;
          }
          if (kind === "executable") {
            return {
              ...command,
              executablePath: "/outside/python",
            };
          }
          return {
            ...command,
            arguments: [
              ...command.arguments,
              kind === "host" ? "--host" : "--port",
              kind === "host" ? "0.0.0.0" : "9000",
            ],
          };
        },
        portAvailabilityProbe: {
          assertAvailable: async () => {
            preflightCount += 1;
          },
        },
        foregroundProcess: {
          start: () => {
            spawnCount += 1;
            return createControlledChild().handle;
          },
        },
      });

      await assert.rejects(
        server.run({
          runtime: "sglang",
          manifest: createManifest("sglang"),
          installationDirectory: "/managed/sglang",
          model: "model",
        }),
        (error: unknown) =>
          error instanceof AlriError && error.code === "stateInvalid",
      );
      assert.equal(preflightCount, 0);
      assert.equal(spawnCount, 0);
    });
  }
});

test("preserves the builder network opt-in contract before spawning", async () => {
  let preflightCount = 0;
  let spawnCount = 0;
  const server = new PythonRuntimeForegroundServer({
    ...noOpServerDependencies,
    portAvailabilityProbe: {
      assertAvailable: async () => {
        preflightCount += 1;
      },
    },
    foregroundProcess: {
      start: () => {
        spawnCount += 1;
        return createControlledChild().handle;
      },
    },
  });

  await assert.rejects(
    server.run({
      runtime: "vllm",
      manifest: createManifest("vllm"),
      installationDirectory: "/managed/vllm",
      model: "model",
      host: "0.0.0.0",
    }),
    /allowNetwork: true/u,
  );
  assert.equal(preflightCount, 0);
  assert.equal(spawnCount, 0);
});

test("rejects an SGLang served model name containing a colon before spawning", async () => {
  let preflightCount = 0;
  const server = new PythonRuntimeForegroundServer({
    ...noOpServerDependencies,
    portAvailabilityProbe: {
      assertAvailable: async () => {
        preflightCount += 1;
      },
    },
  });

  await assert.rejects(
    server.run({
      runtime: "sglang",
      manifest: createManifest("sglang"),
      installationDirectory: "/managed/sglang",
      model: "model",
      servedModelName: "unsafe:name",
    }),
    /cannot contain a colon/u,
  );
  assert.equal(preflightCount, 0);
});

test("does not spawn when port preflight fails", async () => {
  const expectedError = new Error("occupied");
  let spawnCount = 0;
  const server = new PythonRuntimeForegroundServer({
    ...noOpServerDependencies,
    portAvailabilityProbe: {
      assertAvailable: async () => {
        throw expectedError;
      },
    },
    foregroundProcess: {
      start: () => {
        spawnCount += 1;
        return createControlledChild().handle;
      },
    },
  });

  await assert.rejects(
    server.run({
      runtime: "vllm",
      manifest: createManifest("vllm"),
      installationDirectory: "/managed/vllm",
      model: "model",
    }),
    (error: unknown) => error === expectedError,
  );
  assert.equal(spawnCount, 0);
});

test("does not report ready when the owned child exits at the readiness boundary", async () => {
  const child = createControlledChild();
  let readyCalled = false;
  const server = new PythonRuntimeForegroundServer({
    ...noOpServerDependencies,
    portAvailabilityProbe: { assertAvailable: async () => undefined },
    foregroundProcess: { start: () => child.handle },
    readinessProbe: { waitForReady: readyImmediately },
    afterReady: async () => {
      child.resolveExit({ exitCode: 9, signal: null });
      await Promise.resolve();
    },
  });

  await assert.rejects(
    server.run({
      runtime: "vllm",
      manifest: createManifest("vllm"),
      installationDirectory: "/managed/vllm",
      model: "model",
      onReady: () => {
        readyCalled = true;
      },
    }),
    /vllm exited with exit code 9/u,
  );
  assert.equal(readyCalled, false);
  assert.deepEqual(child.terminationSignals, ["SIGTERM"]);
});

test("rejects foreign Python health before a child exits 50ms later", async () => {
  const operations: string[] = [];
  let readyCalled = false;
  let resolveExit: (result: ForegroundProcessExit) => void = () => undefined;
  const exit = new Promise<ForegroundProcessExit>((resolvePromise) => {
    resolveExit = resolvePromise;
  });
  const server = new PythonRuntimeForegroundServer({
    endpointLeaseProvider: {
      acquire: async () => {
        operations.push("lease");
        return {
          release: async () => {
            operations.push("release");
          },
        };
      },
    },
    portAvailabilityProbe: {
      assertAvailable: async () => {
        operations.push("preflight");
      },
    },
    foregroundProcess: {
      start: () => {
        operations.push("spawn");
        setTimeout(() => {
          operations.push("exit");
          resolveExit({ exitCode: 1, signal: null });
        }, 50);
        return {
          exit,
          terminate: () => {
            operations.push("terminate");
            return true;
          },
        };
      },
    },
    readinessProbe: {
      waitForReady: async (endpoint) => {
        operations.push("health");
        return {
          endpoint: String(endpoint),
          attempts: 1,
          elapsedMilliseconds: 0,
        };
      },
    },
    identityVerifier: new PythonServerIdentityVerifier({
      fetch: async (endpoint) => {
        operations.push(`identity:${endpoint}`);
        return {
          status: 200,
          json: async () => ({
            object: "list",
            data: [
              {
                id: "foreign",
                object: "model",
                owned_by: "vllm",
                root: "foreign",
                parent: null,
              },
            ],
          }),
        };
      },
    }),
  });

  await assert.rejects(
    server.run({
      runtime: "vllm",
      manifest: createManifest("vllm"),
      installationDirectory: "/managed/vllm",
      model: "owned-model",
      onReady: () => {
        readyCalled = true;
      },
    }),
    /identity verification failed/u,
  );
  assert.equal(readyCalled, false);
  assert.deepEqual(operations, [
    "lease",
    "preflight",
    "spawn",
    "health",
    "identity:http://127.0.0.1:8000/v1/models",
    "terminate",
    "exit",
    "release",
  ]);
});

test("cancels startup before readiness and cleans its AbortSignal listener", async () => {
  const controller = new AbortController();
  const expectedError = new Error("cancel before ready");
  const child = createControlledChild();
  let notifyProbeStarted: () => void = () => undefined;
  const probeStarted = new Promise<void>((resolvePromise) => {
    notifyProbeStarted = resolvePromise;
  });
  const server = new PythonRuntimeForegroundServer({
    ...noOpServerDependencies,
    portAvailabilityProbe: { assertAvailable: async () => undefined },
    foregroundProcess: { start: () => child.handle },
    readinessProbe: {
      waitForReady: async () => {
        notifyProbeStarted();
        return new Promise<HttpReadinessProbeResult>(() => undefined);
      },
    },
  });

  const result = server.run({
    runtime: "sglang",
    manifest: createManifest("sglang"),
    installationDirectory: "/managed/sglang",
    model: "model",
    signal: controller.signal,
  });
  await probeStarted;
  controller.abort(expectedError);

  await assert.rejects(result, (error: unknown) => error === expectedError);
  assert.deepEqual(child.terminationSignals, ["SIGTERM"]);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("cancels the owned child after readiness and cleans its AbortSignal listener", async () => {
  const controller = new AbortController();
  const expectedError = new Error("cancel after ready");
  const child = createControlledChild();
  let notifyReady: () => void = () => undefined;
  const readyCalled = new Promise<void>((resolvePromise) => {
    notifyReady = resolvePromise;
  });
  const server = new PythonRuntimeForegroundServer({
    ...noOpServerDependencies,
    portAvailabilityProbe: { assertAvailable: async () => undefined },
    foregroundProcess: { start: () => child.handle },
    readinessProbe: { waitForReady: readyImmediately },
    afterReady: async () => undefined,
  });

  const result = server.run({
    runtime: "vllm",
    manifest: createManifest("vllm"),
    installationDirectory: "/managed/vllm",
    model: "model",
    signal: controller.signal,
    onReady: () => {
      notifyReady();
    },
  });
  await readyCalled;
  controller.abort(expectedError);

  await assert.rejects(result, (error: unknown) => error === expectedError);
  assert.deepEqual(child.terminationSignals, ["SIGTERM"]);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("an already aborted request performs no validation, preflight, or spawn", async () => {
  const controller = new AbortController();
  const expectedError = new Error("already cancelled");
  controller.abort(expectedError);
  let preflightCount = 0;
  let spawnCount = 0;
  const server = new PythonRuntimeForegroundServer({
    ...noOpServerDependencies,
    portAvailabilityProbe: {
      assertAvailable: async () => {
        preflightCount += 1;
      },
    },
    foregroundProcess: {
      start: () => {
        spawnCount += 1;
        return createControlledChild().handle;
      },
    },
  });

  await assert.rejects(
    server.run({
      runtime: "sglang",
      manifest: createManifest("vllm"),
      installationDirectory: "/managed/sglang",
      model: "model",
      signal: controller.signal,
    }),
    (error: unknown) => error === expectedError,
  );
  assert.equal(preflightCount, 0);
  assert.equal(spawnCount, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("terminates the owned child when onReady throws", async () => {
  const expectedError = new Error("consumer failed");
  const child = createControlledChild();
  const server = new PythonRuntimeForegroundServer({
    ...noOpServerDependencies,
    portAvailabilityProbe: { assertAvailable: async () => undefined },
    foregroundProcess: { start: () => child.handle },
    readinessProbe: { waitForReady: readyImmediately },
    afterReady: async () => undefined,
  });

  await assert.rejects(
    server.run({
      runtime: "sglang",
      manifest: createManifest("sglang"),
      installationDirectory: "/managed/sglang",
      model: "model",
      onReady: () => {
        throw expectedError;
      },
    }),
    (error: unknown) => error === expectedError,
  );
  assert.deepEqual(child.terminationSignals, ["SIGTERM"]);
});

interface ControlledChild {
  readonly handle: ForegroundProcessHandle;
  readonly terminationSignals: NodeJS.Signals[];
  resolveExit(result: ForegroundProcessExit): void;
}

function createControlledChild(): ControlledChild {
  let resolveExit: (result: ForegroundProcessExit) => void = () => undefined;
  const exit = new Promise<ForegroundProcessExit>((resolvePromise) => {
    resolveExit = resolvePromise;
  });
  const terminationSignals: NodeJS.Signals[] = [];
  return {
    handle: {
      exit,
      terminate: (signal = "SIGTERM") => {
        terminationSignals.push(signal);
        resolveExit({ exitCode: null, signal });
        return true;
      },
    },
    terminationSignals,
    resolveExit,
  };
}

const noOpServerDependencies = {
  endpointLeaseProvider: {
    acquire: async () => ({ release: async () => undefined }),
  },
  identityVerifier: {
    verify: async () => undefined,
  },
};

async function readyImmediately(
  endpoint: string | URL,
): Promise<HttpReadinessProbeResult> {
  return {
    endpoint: String(endpoint),
    attempts: 1,
    elapsedMilliseconds: 0,
  };
}

function createManifest(
  runtime: "sglang" | "vllm",
  serverExecutable: string | null =
    runtime === "sglang" ? "venv/bin/python" : "venv/bin/vllm",
): RuntimeInstallManifest {
  return {
    schemaVersion: 1,
    installId: `${runtime}@1.0.0/linux-x64-cuda`,
    runtime,
    version: "1.0.0",
    backend: "cuda",
    variant: runtime === "sglang" ? "cu130" : "cu129",
    platform: "linux",
    architecture: "x64",
    executables: {
      python: "venv/bin/python",
      ...(serverExecutable === null ? {} : { server: serverExecutable }),
    },
    capabilities: ["server", "openai-compatible-api"],
    assets: [],
    installedAt: "2026-08-04T00:00:00.000Z",
    alriVersion: "0.1.0",
  };
}
