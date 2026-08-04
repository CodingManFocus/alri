import { AlriError } from "../domain/errors.js";
import type { CommandSpec } from "../domain/process.js";
import {
  createHealthProbeUrl,
  HealthProbe,
  TcpPortAvailabilityProbe,
  type HealthProbeOptions,
  type HealthProbeResult,
} from "../infrastructure/http/healthProbe.js";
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

export interface ServerPortAvailabilityProbe {
  assertAvailable(host: string, port: number): Promise<void>;
}

export interface LlamaCppForegroundServerDependencies {
  readonly foregroundProcess?: ForegroundProcessStarter;
  readonly healthProbe?: ServerHealthProbe;
  readonly portAvailabilityProbe?: ServerPortAvailabilityProbe;
  readonly afterReady?: () => Promise<void>;
}

export class LlamaCppForegroundServer {
  private readonly foregroundProcess: ForegroundProcessStarter;
  private readonly healthProbe: ServerHealthProbe;
  private readonly portAvailabilityProbe: ServerPortAvailabilityProbe;
  private readonly afterReady: () => Promise<void>;

  public constructor(
    dependencies: LlamaCppForegroundServerDependencies = {},
  ) {
    this.foregroundProcess =
      dependencies.foregroundProcess ?? new ForegroundProcess();
    this.healthProbe = dependencies.healthProbe ?? new HealthProbe();
    this.portAvailabilityProbe =
      dependencies.portAvailabilityProbe ?? new TcpPortAvailabilityProbe();
    this.afterReady = dependencies.afterReady ?? waitForNextTurn;
  }

  public async run(
    request: LlamaCppForegroundServerRequest,
  ): Promise<ForegroundProcessExit> {
    const launch = createLlamaCppServerLaunch(request);
    await this.portAvailabilityProbe.assertAvailable(launch.host, launch.port);
    const child = this.foregroundProcess.start(launch.command);
    const endpoint = createHealthProbeUrl(launch.host, launch.port);

    try {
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
      child.terminate("SIGTERM");
      void child.exit.catch(() => undefined);
      throw error;
    }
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
