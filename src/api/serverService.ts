import { join } from "node:path";

import { AlriError } from "../domain/errors.js";
import type { ForegroundProcessExit } from "../infrastructure/process/foregroundProcess.js";
import type { RuntimeInstallationStore } from "../infrastructure/runtimeInstallationStore.js";
import {
  SecureApiKeyFileReader,
  type ApiKeyFileReader,
} from "../infrastructure/security/apiKeyFileReader.js";
import type { LlamaCppForegroundServer } from "../application/foregroundServer.js";
import { assertSuccessfulForegroundProcess } from "../application/foregroundProcessExit.js";
import type { ModelManager } from "../application/modelManager.js";
import type { PythonRuntimeForegroundServer } from "../application/pythonRuntimeForegroundServer.js";
import { createLlamaCppServerLaunch } from "../runtime/llamaCpp/llamaCppServerCommand.js";
import { buildSglangServerCommand } from "../runtime/sglang/sglangServerCommand.js";
import { buildVllmServerCommand } from "../runtime/vllm/vllmServerCommand.js";
import {
  createOpenAiCompatibleClient,
  type OpenAiCompatibleClient,
} from "./openAiCompatibleClient.js";
import type {
  AlriLlamaCppServerStartRequest,
  AlriRunningServer,
  AlriRuntimeInstallation,
  AlriRuntimeName,
  AlriServerService,
  AlriServerStartRequest,
  AlriSglangServerStartRequest,
  AlriVllmServerStartRequest,
} from "./alri.js";
import {
  assertPublicKeys,
  requirePublicRecord,
  requirePublicRuntimeName,
  requirePublicText,
  validateOptionalPublicFunction,
  validateOptionalPublicSignal,
} from "./publicInputValidation.js";
import { toNativeAbortSignal } from "./nativeAbortSignal.js";

type InstallationSelector = Pick<RuntimeInstallationStore, "getSelected">;
type ModelResolver = Pick<ModelManager, "resolve">;
type LlamaCppServerRunner = Pick<LlamaCppForegroundServer, "run">;
type PythonServerRunner = Pick<PythonRuntimeForegroundServer, "run">;

export interface ServerServiceDependencies {
  readonly installationStore: InstallationSelector;
  readonly modelManager: ModelResolver;
  readonly llamaCppForegroundServer: LlamaCppServerRunner;
  readonly pythonRuntimeForegroundServer: PythonServerRunner;
  readonly apiKeyFileReader?: ApiKeyFileReader;
  readonly inferenceClientFactory?: typeof createOpenAiCompatibleClient;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: NodeJS.Architecture;
}

const serverBaseKeys = [
  "runtime",
  "model",
  "host",
  "port",
  "allowNetwork",
  "startupTimeoutMilliseconds",
  "healthIntervalMilliseconds",
  "signal",
];
const llamaCppServerKeys = new Set([
  ...serverBaseKeys,
  "expectedSha256",
  "onProgress",
  "alias",
  "ctxSize",
  "gpuLayers",
  "threads",
  "threadsBatch",
  "parallel",
  "batchSize",
  "ubatchSize",
  "threadsHttp",
  "timeoutSeconds",
  "flashAttention",
  "splitMode",
  "mainGpu",
  "tensorSplit",
  "device",
  "mmap",
  "mlock",
  "continuousBatching",
  "contextShift",
  "warmup",
  "cachePrompt",
  "metrics",
  "slots",
  "apiKeyFile",
  "offline",
  "passthroughArguments",
]);
const pythonServerCommonKeys = [
  ...serverBaseKeys,
  "tensorParallelSize",
  "servedModelName",
  "trustRemoteCode",
  "dataType",
  "extraArgs",
  "workingDirectory",
  "environment",
];
const sglangServerKeys = new Set([
  ...pythonServerCommonKeys,
  "contextLength",
  "memoryFractionStatic",
  "disableCudaGraph",
]);
const vllmServerKeys = new Set([
  ...pythonServerCommonKeys,
  "maxModelLength",
  "gpuMemoryUtilization",
  "generationConfig",
]);
const maximumTimerMilliseconds = 2_147_483_647;

interface ServerReadyDetails {
  readonly host: string;
  readonly port: number;
  readonly healthEndpoint: string;
  readonly startupMilliseconds: number;
  readonly runtimeModel: string;
  readonly servedModelName: string;
}

interface ServerLifecycleRequest {
  readonly runtime: AlriRuntimeName;
  readonly modelReference: string;
  readonly installation: AlriRuntimeInstallation;
  readonly externalSignal?: AbortSignal;
  readonly apiKey?: string;
  readonly run: (
    signal: AbortSignal,
    onReady: (ready: ServerReadyDetails) => void,
  ) => Promise<ForegroundProcessExit>;
}

class ManagedStopReason extends Error {
  public constructor() {
    super("ALRI managed server stop requested.");
    this.name = "ManagedStopReason";
  }
}

export class ServerService implements AlriServerService {
  private readonly apiKeyFileReader: ApiKeyFileReader;
  private readonly inferenceClientFactory: typeof createOpenAiCompatibleClient;
  private readonly platform: NodeJS.Platform;
  private readonly architecture: NodeJS.Architecture;

  public constructor(private readonly dependencies: ServerServiceDependencies) {
    this.apiKeyFileReader =
      dependencies.apiKeyFileReader ?? new SecureApiKeyFileReader();
    this.inferenceClientFactory =
      dependencies.inferenceClientFactory ?? createOpenAiCompatibleClient;
    this.platform = dependencies.platform ?? process.platform;
    this.architecture = dependencies.architecture ?? process.arch;
  }

  public async start(
    request: AlriServerStartRequest,
  ): Promise<AlriRunningServer> {
    validateServerStartRequest(request);
    request.signal?.throwIfAborted();
    const runtime = request.runtime ?? "llama.cpp";
    const installation = await this.requireSelected(runtime);
    request.signal?.throwIfAborted();
    try {
      this.preflight(request, installation);
    } catch (error) {
      if (error instanceof AlriError) {
        throw error;
      }
      throw new AlriError(
        `Invalid ${displayRuntime(runtime)} server request.`,
        { code: "invalidArguments", cause: error },
      );
    }
    return isLlamaCppRequest(request)
      ? await this.startLlamaCpp(request, installation)
      : await this.startPython(request, installation);
  }

  private async startLlamaCpp(
    request: AlriLlamaCppServerStartRequest,
    installation: AlriRuntimeInstallation,
  ): Promise<AlriRunningServer> {
    request.signal?.throwIfAborted();
    const apiKey =
      request.apiKeyFile === undefined
        ? undefined
        : await this.apiKeyFileReader.readFirstKey(request.apiKeyFile);
    request.signal?.throwIfAborted();
    const model = await this.dependencies.modelManager.resolve(request.model, {
      ...(request.expectedSha256 === undefined
        ? {}
        : { expectedSha256: request.expectedSha256 }),
      ...(request.signal === undefined
        ? {}
        : { signal: toNativeAbortSignal(request.signal) }),
      ...(request.onProgress === undefined
        ? {}
        : { onProgress: request.onProgress }),
    });
    request.signal?.throwIfAborted();
    const {
      runtime: _runtime,
      model: _model,
      expectedSha256: _expectedSha256,
      onProgress: _onProgress,
      signal: externalSignal,
      ...serverOptions
    } = request;
    void _runtime;
    void _model;
    void _expectedSha256;
    void _onProgress;

    return await this.startLifecycle({
      runtime: "llama.cpp",
      modelReference: request.model,
      installation,
      ...(externalSignal === undefined
        ? {}
        : { externalSignal: toNativeAbortSignal(externalSignal) }),
      ...(apiKey === undefined ? {} : { apiKey }),
      run: async (signal, onReady) =>
        await this.dependencies.llamaCppForegroundServer.run({
          ...serverOptions,
          manifest: installation.manifest,
          installationDirectory: installation.directory,
          modelPath: model.localPath,
          signal,
          onReady: (ready) => {
            onReady({
              host: ready.host,
              port: ready.port,
              healthEndpoint: ready.endpoint,
              startupMilliseconds: ready.elapsedMilliseconds,
              runtimeModel: model.localPath,
              servedModelName: ready.alias,
            });
          },
        }),
    });
  }

  private async startPython(
    request: AlriSglangServerStartRequest | AlriVllmServerStartRequest,
    installation: AlriRuntimeInstallation,
  ): Promise<AlriRunningServer> {
    request.signal?.throwIfAborted();
    const { signal: externalSignal, ...serverOptions } = request;
    return await this.startLifecycle({
      runtime: request.runtime,
      modelReference: request.model,
      installation,
      ...(externalSignal === undefined
        ? {}
        : { externalSignal: toNativeAbortSignal(externalSignal) }),
      run: async (signal, onReady) =>
        await this.dependencies.pythonRuntimeForegroundServer.run({
          ...serverOptions,
          manifest: installation.manifest,
          installationDirectory: installation.directory,
          signal,
          onReady: (ready) => {
            onReady({
              host: ready.host,
              port: ready.port,
              healthEndpoint: ready.endpoint,
              startupMilliseconds: ready.elapsedMilliseconds,
              runtimeModel: ready.model,
              servedModelName: request.servedModelName ?? ready.model,
            });
          },
        }),
    });
  }

  private async startLifecycle(
    request: ServerLifecycleRequest,
  ): Promise<AlriRunningServer> {
    const stopController = new AbortController();
    const stopReason = new ManagedStopReason();
    const signal =
      request.externalSignal === undefined
        ? stopController.signal
        : AbortSignal.any([request.externalSignal, stopController.signal]);
    let resolveReady: (ready: ServerReadyDetails) => void = () => undefined;
    const ready = new Promise<ServerReadyDetails>((resolvePromise) => {
      resolveReady = resolvePromise;
    });
    const execution = request.run(signal, resolveReady);
    const closed = execution
      .then((exit) => {
        assertSuccessfulForegroundProcess(exit, {
          description: `${displayRuntime(request.runtime)} server`,
          failureCode: "serverStartFailed",
        });
      })
      .catch((error: unknown) => {
        if (error === stopReason) {
          return;
        }
        throw error;
      });
    void closed.catch(() => undefined);

    const readyDetails = await Promise.race([
      ready,
      closed.then(() => {
        throw new AlriError(
          `${displayRuntime(request.runtime)} exited before reporting readiness.`,
          { code: "serverStartFailed" },
        );
      }),
    ]);
    await Promise.race([
      closed.then(() => {
        throw new AlriError(
          `${displayRuntime(request.runtime)} exited at the readiness boundary.`,
          { code: "serverStartFailed" },
        );
      }),
      waitForNextTurn(),
    ]);
    if (signal.aborted) {
      await closed.catch(() => undefined);
      throw signal.reason ??
        new AlriError(`${displayRuntime(request.runtime)} start was cancelled.`, {
          code: "cancelled",
        });
    }
    const baseUrl = formatBaseUrl(readyDetails.host, readyDetails.port);
    let inference: OpenAiCompatibleClient;
    try {
      inference = this.inferenceClientFactory({
        baseUrl,
        ...(request.apiKey === undefined ? {} : { apiKey: request.apiKey }),
      });
    } catch (error) {
      stopController.abort(stopReason);
      await closed.catch(() => undefined);
      throw error;
    }

    const stop = async (): Promise<void> => {
      if (!stopController.signal.aborted) {
        stopController.abort(stopReason);
      }
      await closed;
    };
    return {
      runtime: request.runtime,
      version: request.installation.manifest.version,
      modelReference: request.modelReference,
      runtimeModel: readyDetails.runtimeModel,
      servedModelName: readyDetails.servedModelName,
      baseUrl,
      apiBaseUrl: `${baseUrl}/v1`,
      healthEndpoint: readyDetails.healthEndpoint,
      startupMilliseconds: readyDetails.startupMilliseconds,
      installation: request.installation,
      inference,
      closed,
      stop,
    };
  }

  private async requireSelected(
    runtime: AlriRuntimeName,
  ): Promise<AlriRuntimeInstallation> {
    const installation = await this.dependencies.installationStore.getSelected(
      runtime,
    );
    if (installation !== undefined) {
      if (installation.manifest.runtime !== runtime) {
        throw new AlriError(
          `The selected ${displayRuntime(runtime)} state points to a ${displayRuntime(installation.manifest.runtime)} installation.`,
          {
            code: "stateInvalid",
            hint: `Reinstall or reselect ${displayRuntime(runtime)} before serving.`,
          },
        );
      }
      if (
        installation.manifest.platform !== this.platform ||
        installation.manifest.architecture !== this.architecture
      ) {
        throw new AlriError(
          `The selected ${displayRuntime(runtime)} installation targets ${installation.manifest.platform}/${installation.manifest.architecture}, not ${this.platform}/${this.architecture}.`,
          {
            code: "stateInvalid",
            hint: `Install ${displayRuntime(runtime)} for the current host before serving.`,
          },
        );
      }
      return installation;
    }
    throw new AlriError(
      `No selected ${displayRuntime(runtime)} installation was found.`,
      {
        code: "runtimeNotInstalled",
        hint: `Call alri.runtimes.ensure({ runtime: ${JSON.stringify(runtime)} }) before starting the server.`,
      },
    );
  }

  private preflight(
    request: AlriServerStartRequest,
    installation: AlriRuntimeInstallation,
  ): void {
    validateDuration(
      request.startupTimeoutMilliseconds,
      "startupTimeoutMilliseconds",
    );
    validateDuration(
      request.healthIntervalMilliseconds,
      "healthIntervalMilliseconds",
    );
    if (isLlamaCppRequest(request)) {
      const {
        runtime: _runtime,
        model: _model,
        expectedSha256: _expectedSha256,
        onProgress: _onProgress,
        signal: _signal,
        startupTimeoutMilliseconds: _startupTimeoutMilliseconds,
        healthIntervalMilliseconds: _healthIntervalMilliseconds,
        ...serverOptions
      } = request;
      void _runtime;
      void _model;
      void _expectedSha256;
      void _onProgress;
      void _signal;
      void _startupTimeoutMilliseconds;
      void _healthIntervalMilliseconds;
      createLlamaCppServerLaunch({
        ...serverOptions,
        manifest: installation.manifest,
        installationDirectory: installation.directory,
        modelPath: join(installation.directory, ".alri-preflight.gguf"),
      });
      return;
    }

    const {
      runtime,
      signal: _signal,
      startupTimeoutMilliseconds: _startupTimeoutMilliseconds,
      healthIntervalMilliseconds: _healthIntervalMilliseconds,
      ...serverOptions
    } = request;
    void _signal;
    void _startupTimeoutMilliseconds;
    void _healthIntervalMilliseconds;
    const virtualEnvironmentDirectory = join(installation.directory, "venv");
    if (runtime === "sglang") {
      buildSglangServerCommand(virtualEnvironmentDirectory, serverOptions);
    } else {
      buildVllmServerCommand(virtualEnvironmentDirectory, serverOptions);
    }
  }
}

async function waitForNextTurn(): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    setImmediate(resolvePromise);
  });
}

function validateServerStartRequest(request: AlriServerStartRequest): void {
  const record = requirePublicRecord(request, "server start request");
  const runtime =
    record.runtime === undefined
      ? "llama.cpp"
      : requirePublicRuntimeName(record.runtime);
  assertPublicKeys(
    record,
    runtime === "llama.cpp"
      ? llamaCppServerKeys
      : runtime === "sglang"
        ? sglangServerKeys
        : vllmServerKeys,
    `${runtime} server start request`,
  );
  requirePublicText(record.model, "model");
  validateOptionalPublicSignal(record.signal);
  if (runtime === "llama.cpp") {
    validateOptionalPublicFunction(record.onProgress, "onProgress");
  }
}

function validateDuration(value: number | undefined, name: string): void {
  if (
    value !== undefined &&
    (!Number.isSafeInteger(value) ||
      value <= 0 ||
      value > maximumTimerMilliseconds)
  ) {
    throw new AlriError(
      `${name} must be a positive integer no greater than ${maximumTimerMilliseconds}.`,
      { code: "invalidArguments" },
    );
  }
}

function formatBaseUrl(host: string, port: number): string {
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return `http://${formattedHost}:${String(port)}`;
}

function displayRuntime(runtime: AlriRuntimeName): string {
  if (runtime === "sglang") {
    return "SGLang";
  }
  return runtime === "vllm" ? "vLLM" : "llama.cpp";
}

function isLlamaCppRequest(
  request: AlriServerStartRequest,
): request is AlriLlamaCppServerStartRequest {
  return request.runtime === undefined || request.runtime === "llama.cpp";
}
