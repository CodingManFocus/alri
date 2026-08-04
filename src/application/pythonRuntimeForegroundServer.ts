import { isIP } from "node:net";
import { isAbsolute, join, relative, resolve } from "node:path";

import { AlriError } from "../domain/errors.js";
import type { RuntimeInstallManifest } from "../domain/installation.js";
import type { CommandSpec } from "../domain/process.js";
import { resolveAppPaths } from "../infrastructure/appPaths.js";
import { TcpPortAvailabilityProbe } from "../infrastructure/http/healthProbe.js";
import {
  HttpReadinessProbe,
  type HttpReadinessProbeOptions,
  type HttpReadinessProbeResult,
} from "../infrastructure/http/readinessProbe.js";
import {
  PythonServerIdentityVerifier,
  type PythonServerIdentityRequest,
} from "../infrastructure/http/serverIdentityVerifier.js";
import {
  ManagedEndpointLeaseManager,
  type ManagedEndpointLeaseProvider,
} from "../infrastructure/managedEndpointLease.js";
import {
  ForegroundProcess,
  type ForegroundProcessExit,
  type ForegroundProcessHandle,
} from "../infrastructure/process/foregroundProcess.js";
import {
  requireModel,
  requireText,
  type PythonServerCommonOptions,
} from "../runtime/python/pythonServerCommand.js";
import type {
  PythonRuntimeName,
  ShellFreeCommandSpec,
} from "../runtime/python/pythonRuntimeTypes.js";
import {
  buildSglangServerCommand,
  type SglangServerOptions,
} from "../runtime/sglang/sglangServerCommand.js";
import { sglangRuntimeDefinition } from "../runtime/sglang/sglangRuntimeDefinition.js";
import {
  buildVllmServerCommand,
  type VllmServerOptions,
} from "../runtime/vllm/vllmServerCommand.js";
import { vllmRuntimeDefinition } from "../runtime/vllm/vllmRuntimeDefinition.js";

interface PythonRuntimeForegroundRequestOptions {
  readonly manifest: RuntimeInstallManifest;
  readonly installationDirectory: string;
  readonly startupTimeoutMilliseconds?: number;
  readonly healthIntervalMilliseconds?: number;
  readonly signal?: AbortSignal;
  readonly onReady?: (ready: PythonRuntimeForegroundServerReady) => void;
}

export interface SglangForegroundServerRequest
  extends PythonRuntimeForegroundRequestOptions,
    SglangServerOptions {
  readonly runtime: "sglang";
}

export interface VllmForegroundServerRequest
  extends PythonRuntimeForegroundRequestOptions,
    VllmServerOptions {
  readonly runtime: "vllm";
}

export type PythonRuntimeForegroundServerRequest =
  | SglangForegroundServerRequest
  | VllmForegroundServerRequest;

export interface PythonRuntimeForegroundServerReady
  extends HttpReadinessProbeResult {
  readonly runtime: PythonRuntimeName;
  readonly model: string;
  readonly host: string;
  readonly port: number;
}

export type SglangServerCommandBuilder = (
  virtualEnvironmentDirectory: string,
  options: SglangServerOptions,
) => ShellFreeCommandSpec;

export type VllmServerCommandBuilder = (
  virtualEnvironmentDirectory: string,
  options: VllmServerOptions,
) => ShellFreeCommandSpec;

interface ForegroundProcessStarter {
  start(command: CommandSpec): ForegroundProcessHandle;
}

interface PythonRuntimeReadinessProbe {
  waitForReady(
    endpoint: string | URL,
    options?: HttpReadinessProbeOptions,
  ): Promise<HttpReadinessProbeResult>;
}

interface PythonRuntimeIdentityVerifier {
  verify(request: PythonServerIdentityRequest): Promise<void>;
}

export interface PythonRuntimePortAvailabilityProbe {
  assertAvailable(host: string, port: number): Promise<void>;
}

export interface PythonRuntimeForegroundServerDependencies {
  readonly foregroundProcess?: ForegroundProcessStarter;
  readonly readinessProbe?: PythonRuntimeReadinessProbe;
  readonly identityVerifier?: PythonRuntimeIdentityVerifier;
  readonly endpointLeaseProvider?: ManagedEndpointLeaseProvider;
  readonly portAvailabilityProbe?: PythonRuntimePortAvailabilityProbe;
  readonly sglangCommandBuilder?: SglangServerCommandBuilder;
  readonly vllmCommandBuilder?: VllmServerCommandBuilder;
  readonly afterReady?: () => Promise<void>;
}

interface PythonRuntimeServerLaunch {
  readonly runtime: PythonRuntimeName;
  readonly command: ShellFreeCommandSpec;
  readonly model: string;
  readonly host: string;
  readonly port: number;
  readonly endpoint: string;
  readonly expectedModelId: string;
  readonly expectedModel: string;
}

interface AbortObservation {
  readonly promise: Promise<AbortOutcome>;
  readonly dispose: () => void;
}

interface AbortOutcome {
  readonly kind: "aborted";
  readonly reason: unknown;
}

type ProcessLifetimeOutcome =
  | { readonly kind: "exit"; readonly exit: ForegroundProcessExit }
  | AbortOutcome;

type ReadyBoundaryOutcome =
  | ProcessLifetimeOutcome
  | { readonly kind: "nextTurn" };

const defaultHost = "127.0.0.1";
const defaultPorts: Readonly<Record<PythonRuntimeName, number>> = {
  sglang: 30_000,
  vllm: 8_000,
};
const maximumTimerMilliseconds = 2_147_483_647;

export class PythonRuntimeForegroundServer {
  private readonly foregroundProcess: ForegroundProcessStarter;
  private readonly readinessProbe: PythonRuntimeReadinessProbe;
  private readonly identityVerifier: PythonRuntimeIdentityVerifier;
  private readonly endpointLeaseProvider: ManagedEndpointLeaseProvider;
  private readonly portAvailabilityProbe: PythonRuntimePortAvailabilityProbe;
  private readonly sglangCommandBuilder: SglangServerCommandBuilder;
  private readonly vllmCommandBuilder: VllmServerCommandBuilder;
  private readonly afterReady: () => Promise<void>;

  public constructor(
    dependencies: PythonRuntimeForegroundServerDependencies = {},
  ) {
    this.foregroundProcess =
      dependencies.foregroundProcess ?? new ForegroundProcess();
    this.readinessProbe =
      dependencies.readinessProbe ?? new HttpReadinessProbe();
    this.identityVerifier =
      dependencies.identityVerifier ?? new PythonServerIdentityVerifier();
    this.endpointLeaseProvider =
      dependencies.endpointLeaseProvider ??
      new ManagedEndpointLeaseManager(resolveAppPaths().stateDirectory);
    this.portAvailabilityProbe =
      dependencies.portAvailabilityProbe ?? new TcpPortAvailabilityProbe();
    this.sglangCommandBuilder =
      dependencies.sglangCommandBuilder ?? buildSglangServerCommand;
    this.vllmCommandBuilder =
      dependencies.vllmCommandBuilder ?? buildVllmServerCommand;
    this.afterReady = dependencies.afterReady ?? waitForNextTurn;
  }

  public async run(
    request: PythonRuntimeForegroundServerRequest,
  ): Promise<ForegroundProcessExit> {
    throwIfAborted(request.signal);
    const launch = this.createLaunch(request);
    const readinessOptions = createReadinessOptions(request);
    const lease = await this.endpointLeaseProvider.acquire(
      launch.host,
      launch.port,
    );
    let child: ForegroundProcessHandle | undefined;
    let abortObservation: AbortObservation | undefined;
    let terminationRequested = false;
    let operationFailed = false;
    const terminateOwnedChild = (): void => {
      if (terminationRequested || child === undefined) {
        return;
      }
      terminationRequested = true;
      child.terminate("SIGTERM");
    };

    try {
      throwIfAborted(request.signal);
      await waitForOperationOrAbort(
        this.portAvailabilityProbe.assertAvailable(launch.host, launch.port),
        request.signal,
      );
      throwIfAborted(request.signal);
      child = this.foregroundProcess.start(launch.command);
      abortObservation = observeAbort(request.signal);
      throwIfAborted(request.signal);
      const ready = await waitForOperationOrObservedAbort(
        this.readinessProbe.waitForReady(launch.endpoint, {
          ...readinessOptions,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
          earlyExit: child.exit,
        }),
        abortObservation,
      );
      await waitForOperationOrObservedAbort(
        this.identityVerifier.verify({
          runtime: launch.runtime,
          healthEndpoint: launch.endpoint,
          expectedModelId: launch.expectedModelId,
          expectedModel: launch.expectedModel,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
          ...(request.startupTimeoutMilliseconds === undefined
            ? {}
            : {
                timeoutMilliseconds: Math.min(
                  request.startupTimeoutMilliseconds,
                  5_000,
                ),
              }),
        }),
        abortObservation,
      );
      const readyBoundary = await observeReadyBoundary(
        child.exit,
        this.afterReady,
        abortObservation,
      );
      if (readyBoundary.kind === "exit") {
        throw exitedBeforeReadyError(launch.runtime, readyBoundary.exit);
      }
      if (readyBoundary.kind === "aborted") {
        throw readyBoundary.reason;
      }
      throwIfAborted(request.signal);

      request.onReady?.({
        ...ready,
        runtime: launch.runtime,
        model: launch.model,
        host: launch.host,
        port: launch.port,
      });
      throwIfAborted(request.signal);

      const processOutcome = await observeProcessLifetime(
        child.exit,
        abortObservation,
      );
      throwIfAborted(request.signal);
      if (processOutcome.kind === "aborted") {
        throw processOutcome.reason;
      }
      return processOutcome.exit;
    } catch (error) {
      operationFailed = true;
      terminateOwnedChild();
      await child?.exit.catch(() => undefined);
      throw error;
    } finally {
      abortObservation?.dispose();
      try {
        await lease.release();
      } catch (error) {
        if (!operationFailed) {
          throw error;
        }
      }
    }
  }

  private createLaunch(
    request: PythonRuntimeForegroundServerRequest,
  ): PythonRuntimeServerLaunch {
    const installationDirectory = requireInstallationDirectory(
      request.installationDirectory,
    );
    const serverExecutablePath = requireManagedServerExecutable(
      request.manifest,
      request.runtime,
      installationDirectory,
    );
    const commonOptions = createCommonServerOptions(request);
    const virtualEnvironmentDirectory = join(
      installationDirectory,
      "venv",
    );
    const command =
      request.runtime === "sglang"
        ? this.sglangCommandBuilder(virtualEnvironmentDirectory, {
            ...commonOptions,
            ...(request.contextLength === undefined
              ? {}
              : { contextLength: request.contextLength }),
            ...(request.memoryFractionStatic === undefined
              ? {}
              : { memoryFractionStatic: request.memoryFractionStatic }),
            ...(request.disableCudaGraph === undefined
              ? {}
              : { disableCudaGraph: request.disableCudaGraph }),
          })
        : this.vllmCommandBuilder(virtualEnvironmentDirectory, {
            ...commonOptions,
            ...(request.maxModelLength === undefined
              ? {}
              : { maxModelLength: request.maxModelLength }),
            ...(request.gpuMemoryUtilization === undefined
              ? {}
              : { gpuMemoryUtilization: request.gpuMemoryUtilization }),
            ...(request.generationConfig === undefined
              ? {}
              : { generationConfig: request.generationConfig }),
          });
    assertBuilderCommand(command, serverExecutablePath, request.runtime);
    const host = readManagedHost(command, request.runtime);
    const port = readManagedPort(command, request.runtime);
    const expectedHost = stripIpv6Brackets(commonOptions.host);
    if (host !== expectedHost) {
      throw invalidBuilderResult(
        request.runtime,
        `returned host ${host} instead of managed host ${expectedHost}`,
      );
    }
    if (port !== commonOptions.port) {
      throw invalidBuilderResult(
        request.runtime,
        `returned port ${port} instead of managed port ${commonOptions.port}`,
      );
    }

    return {
      runtime: request.runtime,
      command,
      model: commonOptions.model,
      host,
      port,
      endpoint: createReadinessEndpoint(host, port),
      expectedModelId:
        commonOptions.servedModelName ?? commonOptions.model,
      expectedModel: commonOptions.model,
    };
  }
}

function createCommonServerOptions(
  request: PythonRuntimeForegroundServerRequest,
): PythonServerCommonOptions & { readonly host: string; readonly port: number } {
  const servedModelName = normalizeServedModelName(request);
  return {
    model: requireModel(request.model),
    host: request.host ?? defaultHost,
    port: request.port ?? defaultPorts[request.runtime],
    ...(request.allowNetwork === undefined
      ? {}
      : { allowNetwork: request.allowNetwork }),
    ...(request.tensorParallelSize === undefined
      ? {}
      : { tensorParallelSize: request.tensorParallelSize }),
    ...(servedModelName === undefined ? {} : { servedModelName }),
    ...(request.trustRemoteCode === undefined
      ? {}
      : { trustRemoteCode: request.trustRemoteCode }),
    ...(request.dataType === undefined
      ? {}
      : { dataType: request.dataType }),
    ...(request.extraArgs === undefined
      ? {}
      : { extraArgs: request.extraArgs }),
    ...(request.workingDirectory === undefined
      ? {}
      : { workingDirectory: request.workingDirectory }),
    ...(request.environment === undefined
      ? {}
      : { environment: request.environment }),
  };
}

function normalizeServedModelName(
  request: PythonRuntimeForegroundServerRequest,
): string | undefined {
  if (request.servedModelName === undefined) {
    return undefined;
  }
  const servedModelName = requireText(
    request.servedModelName,
    "servedModelName",
  );
  if (request.runtime === "sglang" && servedModelName.includes(":")) {
    throw new AlriError(
      "Invalid server option: SGLang servedModelName cannot contain a colon.",
      { code: "invalidArguments" },
    );
  }
  return servedModelName;
}

function createReadinessOptions(
  request: PythonRuntimeForegroundServerRequest,
): Pick<
  HttpReadinessProbeOptions,
  "timeoutMilliseconds" | "intervalMilliseconds"
> {
  return {
    ...(request.startupTimeoutMilliseconds === undefined
      ? {}
      : {
          timeoutMilliseconds: requireDuration(
            "startupTimeoutMilliseconds",
            request.startupTimeoutMilliseconds,
          ),
        }),
    ...(request.healthIntervalMilliseconds === undefined
      ? {}
      : {
          intervalMilliseconds: requireDuration(
            "healthIntervalMilliseconds",
            request.healthIntervalMilliseconds,
          ),
        }),
  };
}

function requireDuration(name: string, value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > maximumTimerMilliseconds
  ) {
    throw new AlriError(
      `${name} must be a positive integer no greater than ${maximumTimerMilliseconds}.`,
      { code: "invalidArguments", exitCode: 2 },
    );
  }
  return value;
}

function requireInstallationDirectory(value: string): string {
  if (
    value.length === 0 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value) ||
    !isAbsolute(value) ||
    resolve(value) !== value
  ) {
    throw new AlriError(
      "installationDirectory must be a normalized absolute path with no surrounding whitespace or control characters.",
      { code: "invalidArguments", exitCode: 2 },
    );
  }
  return value;
}

function requireManagedServerExecutable(
  manifest: RuntimeInstallManifest,
  runtime: PythonRuntimeName,
  installationDirectory: string,
): string {
  if (manifest.runtime !== runtime) {
    throw new AlriError(
      `Cannot start ${runtime} from a ${manifest.runtime} installation.`,
      { code: "unsupportedRuntime" },
    );
  }
  assertManagedRuntimeManifest(manifest, runtime);

  const relativeExecutablePath = manifest.executables.server;
  if (relativeExecutablePath === undefined) {
    throw new AlriError(
      `The selected ${runtime} installation has no managed server executable.`,
      {
        code: "serverNotFound",
        hint: `Reinstall ${runtime} before starting its server.`,
      },
    );
  }
  if (!isSafeRelativePath(relativeExecutablePath)) {
    throw invalidManagedExecutable(runtime, "is not a safe relative path");
  }

  const expectedRelativePath = join(
    "venv",
    "bin",
    runtime === "sglang" ? "python" : "vllm",
  );
  if (relativeExecutablePath !== expectedRelativePath) {
    throw invalidManagedExecutable(
      runtime,
      `must be ${expectedRelativePath}`,
    );
  }

  const executablePath = resolve(
    installationDirectory,
    ...relativeExecutablePath.split(/[\\/]/u),
  );
  const managedRelativePath = relative(
    installationDirectory,
    executablePath,
  );
  if (
    managedRelativePath === "" ||
    managedRelativePath === ".." ||
    managedRelativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
    isAbsolute(managedRelativePath)
  ) {
    throw invalidManagedExecutable(
      runtime,
      "resolves outside its installation directory",
    );
  }
  return executablePath;
}

function assertManagedRuntimeManifest(
  manifest: RuntimeInstallManifest,
  runtime: PythonRuntimeName,
): void {
  const definition =
    runtime === "sglang" ? sglangRuntimeDefinition : vllmRuntimeDefinition;
  const expectedPythonPath = join("venv", "bin", "python");
  if (
    manifest.platform !== "linux" ||
    !definition.supportedArchitectures.includes(manifest.architecture) ||
    manifest.backend !== "cuda" ||
    manifest.variant !== definition.cudaWheelVariant ||
    manifest.executables.python !== expectedPythonPath ||
    !manifest.capabilities.includes("server") ||
    !manifest.capabilities.includes("openai-compatible-api")
  ) {
    throw new AlriError(
      `The selected ${runtime} manifest is not a supported managed CUDA server installation.`,
      {
        code: "stateInvalid",
        hint: `Reinstall ${runtime} before starting its server.`,
      },
    );
  }
}

function isSafeRelativePath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith("/") &&
    !value.startsWith("\\") &&
    !/^[a-zA-Z]:/u.test(value) &&
    !value.split(/[\\/]/u).includes("..") &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value)
  );
}

function assertBuilderCommand(
  command: ShellFreeCommandSpec,
  serverExecutablePath: string,
  runtime: PythonRuntimeName,
): void {
  if (command.shell !== false) {
    throw invalidBuilderResult(runtime, "did not return a shell-free command");
  }
  if (command.executablePath !== serverExecutablePath) {
    throw invalidBuilderResult(
      runtime,
      `returned ${command.executablePath} instead of managed executable ${serverExecutablePath}`,
    );
  }
}

function readManagedHost(
  command: ShellFreeCommandSpec,
  runtime: PythonRuntimeName,
): string {
  const managedArgumentsStart = runtime === "sglang" ? 4 : 2;
  const hostIndexes = findOptionIndexes(command.arguments, "--host");
  const hostIndex = hostIndexes[0] ?? -1;
  const host = command.arguments[hostIndex + 1];
  if (
    hostIndexes.length !== 1 ||
    hostIndex < managedArgumentsStart ||
    host === undefined ||
    command.arguments.some((argument) => argument.startsWith("--host="))
  ) {
    throw invalidBuilderResult(runtime, "did not return a managed host");
  }
  return host;
}

function readManagedPort(
  command: ShellFreeCommandSpec,
  runtime: PythonRuntimeName,
): number {
  const managedArgumentsStart = runtime === "sglang" ? 4 : 2;
  const portIndexes = findOptionIndexes(command.arguments, "--port");
  const portIndex = portIndexes[0] ?? -1;
  const rawPort = command.arguments[portIndex + 1];
  const port = rawPort === undefined ? Number.NaN : Number(rawPort);
  if (
    portIndexes.length !== 1 ||
    portIndex < managedArgumentsStart ||
    command.arguments.some((argument) => argument.startsWith("--port=")) ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw invalidBuilderResult(runtime, "did not return a valid managed port");
  }
  return port;
}

function findOptionIndexes(
  arguments_: readonly string[],
  option: string,
): readonly number[] {
  return arguments_.flatMap((argument, index) =>
    argument === option ? [index] : [],
  );
}

function createReadinessEndpoint(host: string, port: number): string {
  const readinessHost =
    host === "0.0.0.0"
      ? "127.0.0.1"
      : host === "::" || host === "0:0:0:0:0:0:0:0"
        ? "::1"
        : host;
  const urlHost = isIP(readinessHost) === 6
    ? `[${readinessHost}]`
    : readinessHost;
  try {
    return new URL("/health", `http://${urlHost}:${port}`).toString();
  } catch (error) {
    throw new AlriError(`Invalid server readiness address ${host}:${port}.`, {
      code: "invalidArguments",
      exitCode: 2,
      cause: error,
    });
  }
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]")
    ? host.slice(1, -1)
    : host;
}

async function waitForOperationOrAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  throwIfAborted(signal);
  const abortObservation = observeAbort(signal);
  try {
    return await waitForOperationOrObservedAbort(
      operation,
      abortObservation,
    );
  } finally {
    abortObservation?.dispose();
  }
}

async function waitForOperationOrObservedAbort<T>(
  operation: Promise<T>,
  abortObservation: AbortObservation | undefined,
): Promise<T> {
  if (abortObservation === undefined) {
    return operation;
  }
  const outcome = await Promise.race([
    operation.then((value) => ({ kind: "value", value }) as const),
    abortObservation.promise,
  ]);
  if (outcome.kind === "aborted") {
    throw outcome.reason;
  }
  return outcome.value;
}

function observeAbort(
  signal: AbortSignal | undefined,
): AbortObservation | undefined {
  if (signal === undefined) {
    return undefined;
  }
  if (signal.aborted) {
    return {
      promise: Promise.resolve({
        kind: "aborted",
        reason: abortReason(signal),
      }),
      dispose: () => undefined,
    };
  }

  let listener: (() => void) | undefined;
  const promise = new Promise<AbortOutcome>((resolvePromise) => {
    listener = (): void => {
      resolvePromise({ kind: "aborted", reason: abortReason(signal) });
    };
    signal.addEventListener("abort", listener, { once: true });
  });
  return {
    promise,
    dispose: () => {
      if (listener !== undefined) {
        signal.removeEventListener("abort", listener);
        listener = undefined;
      }
    },
  };
}

async function observeReadyBoundary(
  exit: Promise<ForegroundProcessExit>,
  afterReady: () => Promise<void>,
  abortObservation: AbortObservation | undefined,
): Promise<ReadyBoundaryOutcome> {
  const outcomes: Array<Promise<ReadyBoundaryOutcome>> = [
    exit.then((result) => ({ kind: "exit", exit: result }) as const),
    afterReady().then(() => ({ kind: "nextTurn" }) as const),
  ];
  if (abortObservation !== undefined) {
    outcomes.push(abortObservation.promise);
  }
  return Promise.race(outcomes);
}

async function observeProcessLifetime(
  exit: Promise<ForegroundProcessExit>,
  abortObservation: AbortObservation | undefined,
): Promise<ProcessLifetimeOutcome> {
  if (abortObservation === undefined) {
    return { kind: "exit", exit: await exit };
  }
  return Promise.race([
    exit.then((result) => ({ kind: "exit", exit: result }) as const),
    abortObservation.promise,
  ]);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw abortReason(signal);
  }
}

function abortReason(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    new AlriError("Python runtime server operation was cancelled.", {
      code: "cancelled",
    })
  );
}

function invalidManagedExecutable(
  runtime: PythonRuntimeName,
  reason: string,
): AlriError {
  return new AlriError(
    `The selected ${runtime} managed server executable ${reason}.`,
    {
      code: "stateInvalid",
      hint: `Reinstall ${runtime} before starting its server.`,
    },
  );
}

function invalidBuilderResult(
  runtime: PythonRuntimeName,
  reason: string,
): AlriError {
  return new AlriError(
    `The ${runtime} server command builder ${reason}.`,
    {
      code: "stateInvalid",
      hint: "Fix the application runtime registration before retrying.",
    },
  );
}

function exitedBeforeReadyError(
  runtime: PythonRuntimeName,
  result: ForegroundProcessExit,
): AlriError {
  const detail =
    result.exitCode === null
      ? `signal ${result.signal ?? "unknown"}`
      : `exit code ${result.exitCode}`;
  return new AlriError(
    `${runtime} exited with ${detail} while ALRI was confirming readiness.`,
    {
      code: "serverStartFailed",
      hint: "Inspect the foreground server output above for the startup error.",
    },
  );
}

function waitForNextTurn(): Promise<void> {
  return new Promise((resolvePromise) => {
    setImmediate(resolvePromise);
  });
}
