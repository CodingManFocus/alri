import { AlriError } from "../domain/errors.js";
import type { CommandSpec } from "../domain/process.js";
import { resolveAppPaths } from "../infrastructure/appPaths.js";
import {
  createHealthProbeUrl,
  HealthProbe,
  TcpPortAvailabilityProbe,
  type HealthProbeOptions,
  type HealthProbeResult,
} from "../infrastructure/http/healthProbe.js";
import {
  LlamaCppServerIdentityVerifier,
  type LlamaCppServerIdentityRequest,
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
  createLlamaCppServerLaunch,
  type LlamaCppServerCommandRequest,
} from "../runtime/llamaCpp/llamaCppServerCommand.js";

export interface LlamaCppForegroundServerRequest
  extends LlamaCppServerCommandRequest {
  readonly startupTimeoutMilliseconds?: number;
  readonly healthIntervalMilliseconds?: number;
  readonly signal?: AbortSignal;
  readonly onReady?: (result: LlamaCppForegroundServerReady) => void;
}

export interface LlamaCppForegroundServerReady extends HealthProbeResult {
  readonly host: string;
  readonly port: number;
  readonly alias: string;
}

interface ForegroundProcessStarter {
  start(command: CommandSpec): ForegroundProcessHandle;
}

interface ServerHealthProbe {
  waitForReady(
    endpoint: string | URL,
    options?: HealthProbeOptions,
  ): Promise<HealthProbeResult>;
}

interface LlamaCppIdentityVerifier {
  verify(request: LlamaCppServerIdentityRequest): Promise<void>;
}

export interface ServerPortAvailabilityProbe {
  assertAvailable(host: string, port: number): Promise<void>;
}

export interface LlamaCppForegroundServerDependencies {
  readonly foregroundProcess?: ForegroundProcessStarter;
  readonly healthProbe?: ServerHealthProbe;
  readonly identityVerifier?: LlamaCppIdentityVerifier;
  readonly endpointLeaseProvider?: ManagedEndpointLeaseProvider;
  readonly portAvailabilityProbe?: ServerPortAvailabilityProbe;
  readonly afterReady?: () => Promise<void>;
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

export class LlamaCppForegroundServer {
  private readonly foregroundProcess: ForegroundProcessStarter;
  private readonly healthProbe: ServerHealthProbe;
  private readonly identityVerifier: LlamaCppIdentityVerifier;
  private readonly endpointLeaseProvider: ManagedEndpointLeaseProvider;
  private readonly portAvailabilityProbe: ServerPortAvailabilityProbe;
  private readonly afterReady: () => Promise<void>;

  public constructor(
    dependencies: LlamaCppForegroundServerDependencies = {},
  ) {
    this.foregroundProcess =
      dependencies.foregroundProcess ?? new ForegroundProcess();
    this.healthProbe = dependencies.healthProbe ?? new HealthProbe();
    this.identityVerifier =
      dependencies.identityVerifier ?? new LlamaCppServerIdentityVerifier();
    this.endpointLeaseProvider =
      dependencies.endpointLeaseProvider ??
      new ManagedEndpointLeaseManager(resolveAppPaths().stateDirectory);
    this.portAvailabilityProbe =
      dependencies.portAvailabilityProbe ?? new TcpPortAvailabilityProbe();
    this.afterReady = dependencies.afterReady ?? waitForNextTurn;
  }

  public async run(
    request: LlamaCppForegroundServerRequest,
  ): Promise<ForegroundProcessExit> {
    throwIfAborted(request.signal);
    const launch = createLlamaCppServerLaunch(request);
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
      const endpoint = createHealthProbeUrl(launch.host, launch.port);
      const ready = await waitForOperationOrObservedAbort(
        this.healthProbe.waitForReady(endpoint, {
          ...(request.startupTimeoutMilliseconds === undefined
            ? {}
            : { timeoutMilliseconds: request.startupTimeoutMilliseconds }),
          ...(request.healthIntervalMilliseconds === undefined
            ? {}
            : { intervalMilliseconds: request.healthIntervalMilliseconds }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
          earlyExit: child.exit,
        }),
        abortObservation,
      );
      await waitForOperationOrObservedAbort(
        this.identityVerifier.verify({
          healthEndpoint: endpoint,
          expectedModelPath: launch.modelPath,
          expectedAlias: launch.alias,
          ...(launch.apiKeyFile === undefined
            ? {}
            : { apiKeyFile: launch.apiKeyFile }),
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
        throw exitedBeforeReadyError(readyBoundary.exit);
      }
      if (readyBoundary.kind === "aborted") {
        throw readyBoundary.reason;
      }
      throwIfAborted(request.signal);

      request.onReady?.({
        ...ready,
        host: launch.host,
        port: launch.port,
        alias: launch.alias,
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
    new AlriError("llama.cpp server operation was cancelled.", {
      code: "cancelled",
    })
  );
}

function exitedBeforeReadyError(result: ForegroundProcessExit): AlriError {
  const detail =
    result.exitCode === null
      ? `signal ${result.signal ?? "unknown"}`
      : `exit code ${result.exitCode}`;
  return new AlriError(
    `llama.cpp exited with ${detail} while ALRI was confirming readiness.`,
    {
      code: "serverStartFailed",
      hint: "The selected port may already be in use; inspect the server output above.",
    },
  );
}

function waitForNextTurn(): Promise<void> {
  return new Promise((resolvePromise) => {
    setImmediate(resolvePromise);
  });
}
