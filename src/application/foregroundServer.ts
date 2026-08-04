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
    const launch = createLlamaCppServerLaunch(request);
    throwIfAborted(request.signal);
    const lease = await this.endpointLeaseProvider.acquire(
      launch.host,
      launch.port,
    );
    let child: ForegroundProcessHandle | undefined;
    let operationFailed = false;

    try {
      throwIfAborted(request.signal);
      await this.portAvailabilityProbe.assertAvailable(launch.host, launch.port);
      throwIfAborted(request.signal);
      child = this.foregroundProcess.start(launch.command);
      const endpoint = createHealthProbeUrl(launch.host, launch.port);
      const ready = await this.healthProbe.waitForReady(endpoint, {
        ...(request.startupTimeoutMilliseconds === undefined
          ? {}
          : { timeoutMilliseconds: request.startupTimeoutMilliseconds }),
        ...(request.healthIntervalMilliseconds === undefined
          ? {}
          : { intervalMilliseconds: request.healthIntervalMilliseconds }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        earlyExit: child.exit,
      });
      await this.identityVerifier.verify({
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
      });
      const earlyExit = await observeEarlyExit(child.exit, this.afterReady);
      if (earlyExit !== undefined) {
        throw exitedBeforeReadyError(earlyExit);
      }
      request.onReady?.({
        ...ready,
        host: launch.host,
        port: launch.port,
        alias: launch.alias,
      });
      return await child.exit;
    } catch (error) {
      operationFailed = true;
      if (child !== undefined) {
        child.terminate("SIGTERM");
        await child.exit.catch(() => undefined);
      }
      throw error;
    } finally {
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

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("llama.cpp server operation was cancelled.");
  }
}

async function observeEarlyExit(
  exit: Promise<ForegroundProcessExit>,
  afterReady: () => Promise<void>,
): Promise<ForegroundProcessExit | undefined> {
  return Promise.race([
    exit,
    afterReady().then(() => undefined),
  ]);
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
