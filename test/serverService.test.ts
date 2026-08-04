import assert from "node:assert/strict";
import test from "node:test";

import { ServerService } from "../src/api/serverService.js";
import type {
  OpenAiCompatibleClient,
  OpenAiCompatibleClientOptions,
} from "../src/api/openAiCompatibleClient.js";
import { AlriError } from "../src/domain/errors.js";
import type { RuntimeInstallManifest } from "../src/domain/installation.js";
import type { ResolvedModel } from "../src/domain/model.js";
import type { ForegroundProcessExit } from "../src/infrastructure/process/foregroundProcess.js";
import type { LlamaCppForegroundServerRequest } from "../src/application/foregroundServer.js";
import type { PythonRuntimeForegroundServerRequest } from "../src/application/pythonRuntimeForegroundServer.js";

const digest = "a".repeat(64);
const resolvedModel: ResolvedModel = {
  schemaVersion: 1,
  reference: "tiny",
  name: "tiny",
  sourceKind: "local",
  source: "/models/tiny.gguf",
  localPath: "/models/tiny.gguf",
  managed: false,
  sha256: digest,
  byteLength: 1_024,
  ggufVersion: 3,
};

test("starts a selected llama.cpp runtime, exposes inference, and stops idempotently", async () => {
  const installation = createInstallation("llama.cpp", "b10250", "metal");
  const modelRequests: unknown[] = [];
  const keyFiles: string[] = [];
  const inferenceOptions: OpenAiCompatibleClientOptions[] = [];
  let serverRequest: LlamaCppForegroundServerRequest | undefined;
  let serverSignal: AbortSignal | undefined;
  const inference = createInferenceStub();
  const service = new ServerService({
    installationStore: {
      getSelected: async () => installation,
    },
    modelManager: {
      resolve: async (reference, options) => {
        modelRequests.push({ reference, options });
        return resolvedModel;
      },
    },
    llamaCppForegroundServer: {
      run: async (request) => {
        serverRequest = request;
        serverSignal = request.signal;
        request.onReady?.({
          endpoint: "http://127.0.0.1:9090/health",
          attempts: 2,
          elapsedMilliseconds: 25,
          host: "127.0.0.1",
          port: 9090,
          alias: "tiny-public",
        });
        return await rejectWhenAborted(request.signal);
      },
    },
    pythonRuntimeForegroundServer: {
      run: async () => {
        throw new Error("Python runner must not be used.");
      },
    },
    apiKeyFileReader: {
      readFirstKey: async (filePath) => {
        keyFiles.push(filePath);
        return "local-secret";
      },
    },
    inferenceClientFactory: (options) => {
      inferenceOptions.push(options);
      return inference;
    },
    platform: installation.manifest.platform,
    architecture: installation.manifest.architecture,
  });
  const onProgress = (): void => undefined;

  const running = await service.start({
    model: "tiny",
    host: "127.0.0.1",
    port: 9090,
    alias: "tiny-public",
    ctxSize: 4_096,
    apiKeyFile: "/secrets/llama.keys",
    expectedSha256: digest,
    onProgress,
  });

  assert.deepEqual(modelRequests, [
    {
      reference: "tiny",
      options: { expectedSha256: digest, onProgress },
    },
  ]);
  assert.deepEqual(keyFiles, ["/secrets/llama.keys"]);
  assert.equal(serverRequest?.manifest, installation.manifest);
  assert.equal(serverRequest?.installationDirectory, installation.directory);
  assert.equal(serverRequest?.modelPath, resolvedModel.localPath);
  assert.equal(serverRequest?.ctxSize, 4_096);
  assert.equal(serverRequest?.apiKeyFile, "/secrets/llama.keys");
  assert.equal(running.runtime, "llama.cpp");
  assert.equal(running.version, "b10250");
  assert.equal(running.modelReference, "tiny");
  assert.equal(running.runtimeModel, "/models/tiny.gguf");
  assert.equal(running.servedModelName, "tiny-public");
  assert.equal(running.baseUrl, "http://127.0.0.1:9090");
  assert.equal(running.apiBaseUrl, "http://127.0.0.1:9090/v1");
  assert.equal(running.healthEndpoint, "http://127.0.0.1:9090/health");
  assert.equal(running.startupMilliseconds, 25);
  assert.equal(running.installation, installation);
  assert.equal(running.inference, inference);
  assert.deepEqual(inferenceOptions, [
    { baseUrl: "http://127.0.0.1:9090", apiKey: "local-secret" },
  ]);

  await Promise.all([running.stop(), running.stop(), running.closed]);
  assert.equal(serverSignal?.aborted, true);
  assert.ok(serverSignal?.reason instanceof Error);
  assert.equal(serverSignal.reason.name, "ManagedStopReason");
});

test("preserves an external abort reason after readiness", async () => {
  const installation = createInstallation("llama.cpp", "b10250", "cpu");
  const controller = new AbortController();
  const expectedReason = new Error("caller stopped the server");
  const service = createLlamaService({
    installation,
    run: async (request) => {
      request.onReady?.({
        endpoint: "http://127.0.0.1:8080/health",
        attempts: 1,
        elapsedMilliseconds: 5,
        host: "127.0.0.1",
        port: 8080,
        alias: "tiny",
      });
      return await rejectWhenAborted(request.signal);
    },
  });

  const running = await service.start({ model: "tiny", signal: controller.signal });
  controller.abort(expectedReason);

  await assert.rejects(running.closed, (error: unknown) => error === expectedReason);
});

test("rejects start when cancellation happens in the readiness callback", async () => {
  const installation = createInstallation("llama.cpp", "b10250", "cpu");
  const controller = new AbortController();
  const expectedReason = new Error("cancelled at readiness");
  const service = createLlamaService({
    installation,
    run: async (request) => {
      request.onReady?.({
        endpoint: "http://127.0.0.1:8080/health",
        attempts: 1,
        elapsedMilliseconds: 5,
        host: "127.0.0.1",
        port: 8080,
        alias: "tiny",
      });
      controller.abort(expectedReason);
      return await rejectWhenAborted(request.signal);
    },
  });

  await assert.rejects(
    service.start({ model: "tiny", signal: controller.signal }),
    (error: unknown) => error === expectedReason,
  );
});

test("rejects a natural non-zero server exit after readiness", async () => {
  const installation = createInstallation("llama.cpp", "b10250", "cpu");
  let resolveExit: (exit: ForegroundProcessExit) => void = () => undefined;
  const exit = new Promise<ForegroundProcessExit>((resolvePromise) => {
    resolveExit = resolvePromise;
  });
  const service = createLlamaService({
    installation,
    run: async (request) => {
      request.onReady?.({
        endpoint: "http://127.0.0.1:8080/health",
        attempts: 1,
        elapsedMilliseconds: 5,
        host: "127.0.0.1",
        port: 8080,
        alias: "tiny",
      });
      return await exit;
    },
  });

  const running = await service.start({ model: "tiny" });
  resolveExit({ exitCode: 7, signal: null });

  await assert.rejects(running.closed, (error: unknown) => {
    assert.ok(error instanceof AlriError);
    assert.equal(error.code, "serverStartFailed");
    assert.equal(error.exitCode, 7);
    return true;
  });
});

test("rejects when a server exits successfully before reporting readiness", async () => {
  const installation = createInstallation("llama.cpp", "b10250", "cpu");
  const service = createLlamaService({
    installation,
    run: async () => ({ exitCode: 0, signal: null }),
  });

  await assert.rejects(service.start({ model: "tiny" }), (error: unknown) => {
    assert.ok(error instanceof AlriError);
    assert.equal(error.code, "serverStartFailed");
    assert.match(error.message, /exited before reporting readiness/u);
    return true;
  });
});

test("rejects an immediate exit at the readiness boundary", async () => {
  const installation = createInstallation("llama.cpp", "b10250", "cpu");
  const service = createLlamaService({
    installation,
    run: async (request) => {
      request.onReady?.({
        endpoint: "http://127.0.0.1:8080/health",
        attempts: 1,
        elapsedMilliseconds: 5,
        host: "127.0.0.1",
        port: 8080,
        alias: "tiny",
      });
      return { exitCode: 0, signal: null };
    },
  });

  await assert.rejects(service.start({ model: "tiny" }), (error: unknown) => {
    assert.ok(error instanceof AlriError);
    assert.equal(error.code, "serverStartFailed");
    assert.match(error.message, /readiness boundary/u);
    return true;
  });
});

test("starts Python runtimes without resolving a GGUF model", async () => {
  const installation = createInstallation("vllm", "0.26.0", "cuda");
  const inferenceOptions: OpenAiCompatibleClientOptions[] = [];
  let modelResolutionCount = 0;
  let serverRequest: PythonRuntimeForegroundServerRequest | undefined;
  const service = new ServerService({
    installationStore: {
      getSelected: async () => installation,
    },
    modelManager: {
      resolve: async () => {
        modelResolutionCount += 1;
        return resolvedModel;
      },
    },
    llamaCppForegroundServer: {
      run: async () => {
        throw new Error("llama.cpp runner must not be used.");
      },
    },
    pythonRuntimeForegroundServer: {
      run: async (request) => {
        serverRequest = request;
        request.onReady?.({
          endpoint: "http://[::1]:8123/health",
          attempts: 3,
          elapsedMilliseconds: 40,
          runtime: "vllm",
          model: "owner/model",
          host: "::1",
          port: 8123,
        });
        return await rejectWhenAborted(request.signal);
      },
    },
    inferenceClientFactory: (options) => {
      inferenceOptions.push(options);
      return createInferenceStub();
    },
    platform: installation.manifest.platform,
    architecture: installation.manifest.architecture,
  });

  const running = await service.start({
    runtime: "vllm",
    model: "owner/model",
    host: "::1",
    port: 8123,
    servedModelName: "public-model",
    tensorParallelSize: 2,
    maxModelLength: 8_192,
  });

  assert.equal(modelResolutionCount, 0);
  assert.equal(serverRequest?.runtime, "vllm");
  assert.equal(serverRequest?.manifest, installation.manifest);
  assert.equal(serverRequest?.installationDirectory, installation.directory);
  assert.equal(serverRequest?.model, "owner/model");
  assert.equal(serverRequest?.tensorParallelSize, 2);
  assert.equal(serverRequest?.maxModelLength, 8_192);
  assert.equal(running.runtimeModel, "owner/model");
  assert.equal(running.servedModelName, "public-model");
  assert.equal(running.baseUrl, "http://[::1]:8123");
  assert.equal(running.apiBaseUrl, "http://[::1]:8123/v1");
  assert.deepEqual(inferenceOptions, [{ baseUrl: "http://[::1]:8123" }]);

  await running.stop();
  await running.closed;
});

test("fails before state lookup when the start signal is already aborted", async () => {
  const controller = new AbortController();
  const expectedReason = new Error("cancelled before start");
  controller.abort(expectedReason);
  let lookupCount = 0;
  const service = createLlamaService({
    installation: createInstallation("llama.cpp", "b10250", "cpu"),
    getSelected: async () => {
      lookupCount += 1;
      return undefined;
    },
    run: async () => ({ exitCode: 0, signal: null }),
  });

  await assert.rejects(
    service.start({ model: "tiny", signal: controller.signal }),
    (error: unknown) => error === expectedReason,
  );
  assert.equal(lookupCount, 0);
});

test("reports a missing selected runtime before resolving a model", async () => {
  let modelResolutionCount = 0;
  const service = createLlamaService({
    installation: undefined,
    resolve: async () => {
      modelResolutionCount += 1;
      return resolvedModel;
    },
    run: async () => ({ exitCode: 0, signal: null }),
  });

  await assert.rejects(service.start({ model: "tiny" }), (error: unknown) => {
    assert.ok(error instanceof AlriError);
    assert.equal(error.code, "runtimeNotInstalled");
    assert.match(error.hint ?? "", /runtimes\.ensure/u);
    return true;
  });
  assert.equal(modelResolutionCount, 0);
});

test("stops the ready server when inference client construction fails", async () => {
  const installation = createInstallation("llama.cpp", "b10250", "cpu");
  const expectedError = new Error("invalid inference configuration");
  let serverSignal: AbortSignal | undefined;
  const service = createLlamaService({
    installation,
    run: async (request) => {
      serverSignal = request.signal;
      request.onReady?.({
        endpoint: "http://127.0.0.1:8080/health",
        attempts: 1,
        elapsedMilliseconds: 5,
        host: "127.0.0.1",
        port: 8080,
        alias: "tiny",
      });
      return await rejectWhenAborted(request.signal);
    },
    inferenceClientFactory: () => {
      throw expectedError;
    },
  });

  await assert.rejects(
    service.start({ model: "tiny" }),
    (error: unknown) => error === expectedError,
  );
  assert.equal(serverSignal?.aborted, true);
});

test("rejects unknown or invalid server options before model and key I/O", async () => {
  const installation = createInstallation("llama.cpp", "b10250", "cpu");
  let modelResolutionCount = 0;
  let keyReadCount = 0;
  let runCount = 0;
  const service = new ServerService({
    installationStore: { getSelected: async () => installation },
    modelManager: {
      resolve: async () => {
        modelResolutionCount += 1;
        return resolvedModel;
      },
    },
    llamaCppForegroundServer: {
      run: async () => {
        runCount += 1;
        return { exitCode: 0, signal: null };
      },
    },
    pythonRuntimeForegroundServer: {
      run: async () => {
        throw new Error("Python runner must not be used.");
      },
    },
    apiKeyFileReader: {
      readFirstKey: async () => {
        keyReadCount += 1;
        return "secret";
      },
    },
    platform: installation.manifest.platform,
    architecture: installation.manifest.architecture,
  });

  await assert.rejects(
    service.start({ model: "tiny", typoPort: 9000 } as never),
    (error: unknown) =>
      error instanceof AlriError && error.code === "invalidArguments",
  );
  await assert.rejects(
    service.start({
      model: "tiny",
      port: 0,
      apiKeyFile: "/secrets/llama.keys",
    }),
    (error: unknown) =>
      error instanceof AlriError && error.code === "invalidArguments",
  );
  assert.equal(modelResolutionCount, 0);
  assert.equal(keyReadCount, 0);
  assert.equal(runCount, 0);
});

test("rejects selected installation state for a different runtime", async () => {
  const installation = createInstallation("vllm", "0.26.0", "cuda");
  const service = new ServerService({
    installationStore: { getSelected: async () => installation },
    modelManager: { resolve: async () => resolvedModel },
    llamaCppForegroundServer: {
      run: async () => ({ exitCode: 0, signal: null }),
    },
    pythonRuntimeForegroundServer: {
      run: async () => ({ exitCode: 0, signal: null }),
    },
    platform: installation.manifest.platform,
    architecture: installation.manifest.architecture,
  });

  await assert.rejects(service.start({ model: "tiny" }), (error: unknown) => {
    assert.ok(error instanceof AlriError);
    assert.equal(error.code, "stateInvalid");
    return true;
  });
});

interface LlamaServiceOptions {
  readonly installation: ReturnType<typeof createInstallation> | undefined;
  readonly getSelected?: () => Promise<ReturnType<typeof createInstallation> | undefined>;
  readonly resolve?: () => Promise<ResolvedModel>;
  readonly run: (
    request: LlamaCppForegroundServerRequest,
  ) => Promise<ForegroundProcessExit>;
  readonly inferenceClientFactory?: (
    options: OpenAiCompatibleClientOptions,
  ) => OpenAiCompatibleClient;
}

function createLlamaService(options: LlamaServiceOptions): ServerService {
  return new ServerService({
    installationStore: {
      getSelected:
        options.getSelected ?? (async () => options.installation),
    },
    modelManager: {
      resolve: options.resolve ?? (async () => resolvedModel),
    },
    llamaCppForegroundServer: { run: options.run },
    pythonRuntimeForegroundServer: {
      run: async () => {
        throw new Error("Python runner must not be used.");
      },
    },
    inferenceClientFactory:
      options.inferenceClientFactory ?? (() => createInferenceStub()),
    platform:
      options.installation?.manifest.platform ?? process.platform,
    architecture:
      options.installation?.manifest.architecture ?? process.arch,
  });
}

function createInferenceStub(): OpenAiCompatibleClient {
  return {
    listModels: async () => {
      throw new Error("Inference was not requested by this test.");
    },
    chat: async () => {
      throw new Error("Inference was not requested by this test.");
    },
  };
}

async function rejectWhenAborted(
  signal: AbortSignal | undefined,
): Promise<never> {
  assert.ok(signal);
  if (signal.aborted) {
    throw signal.reason;
  }
  return await new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
}

function createInstallation(
  runtime: "llama.cpp" | "vllm",
  version: string,
  backend: "cpu" | "metal" | "cuda",
) {
  return {
    directory: `/managed/runtimes/${runtime}/${version}/${backend}`,
    manifest: createManifest(runtime, version, backend),
  };
}

function createManifest(
  runtime: "llama.cpp" | "vllm",
  version: string,
  backend: "cpu" | "metal" | "cuda",
): RuntimeInstallManifest {
  return {
    schemaVersion: 1,
    installId: `${runtime}@${version}/test`,
    runtime,
    version,
    backend,
    ...(runtime === "vllm" ? { variant: "cu129" } : {}),
    platform: runtime === "vllm" ? "linux" : "darwin",
    architecture: runtime === "vllm" ? "x64" : "arm64",
    executables:
      runtime === "llama.cpp"
        ? { server: "files/llama-server" }
        : { python: "venv/bin/python", server: "venv/bin/vllm" },
    capabilities: ["server", "openai-compatible-api"],
    assets: [],
    installedAt: "2026-08-04T00:00:00.000Z",
    alriVersion: "0.1.0",
  };
}
