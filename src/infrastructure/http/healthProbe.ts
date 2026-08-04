import { createServer, isIP } from "node:net";

import { AlriError } from "../../domain/errors.js";

export interface HealthResponse {
  readonly status: number;
  readonly body?:
    | {
        cancel(): Promise<void> | void;
      }
    | null;
  json(): Promise<unknown>;
}

export interface HealthFetchOptions {
  readonly method: "GET";
  readonly signal: AbortSignal;
}

export type HealthFetch = (
  endpoint: string,
  options: HealthFetchOptions,
) => Promise<HealthResponse>;

export interface HealthProbeClock {
  now(): number;
  sleep(milliseconds: number, signal?: AbortSignal): Promise<void>;
}

export interface HealthProbeEarlyExit {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface HealthProbeOptions {
  readonly timeoutMilliseconds?: number;
  readonly intervalMilliseconds?: number;
  readonly signal?: AbortSignal;
  readonly earlyExit?: Promise<HealthProbeEarlyExit>;
}

export interface HealthProbeResult {
  readonly endpoint: string;
  readonly attempts: number;
  readonly elapsedMilliseconds: number;
}

export interface HealthProbeDependencies {
  readonly fetch?: HealthFetch;
  readonly clock?: HealthProbeClock;
}

export class TcpPortAvailabilityProbe {
  public async assertAvailable(host: string, port: number): Promise<void> {
    const bindHost = stripIpv6Brackets(host);
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const server = createServer();
      let completed = false;
      const finish = (error?: Error): void => {
        if (completed) {
          return;
        }
        completed = true;
        server.removeAllListeners();
        if (error === undefined) {
          resolvePromise();
        } else {
          rejectPromise(portUnavailableError(bindHost, port, error));
        }
      };

      server.once("error", (error) => {
        finish(error);
      });
      server.listen({ host: bindHost, port, exclusive: true }, () => {
        server.close((error) => {
          finish(error ?? undefined);
        });
      });
    });
  }
}

type ProbeObservation =
  | { readonly ready: true }
  | { readonly ready: false; readonly description: string };

type GuardedOutcome<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "timeout" }
  | { readonly kind: "earlyExit"; readonly exit: HealthProbeEarlyExit }
  | { readonly kind: "aborted"; readonly reason: unknown };

const defaultClock: HealthProbeClock = {
  now: Date.now,
  sleep: sleepWithSignal,
};

export class HealthProbe {
  private readonly fetch: HealthFetch;
  private readonly clock: HealthProbeClock;

  public constructor(dependencies: HealthProbeDependencies = {}) {
    this.fetch = dependencies.fetch ?? defaultHealthFetch;
    this.clock = dependencies.clock ?? defaultClock;
  }

  public async waitForReady(
    endpoint: string | URL,
    options: HealthProbeOptions = {},
  ): Promise<HealthProbeResult> {
    const healthEndpoint = validateEndpoint(endpoint);
    const timeoutMilliseconds = validateDuration(
      "timeoutMilliseconds",
      options.timeoutMilliseconds ?? 120_000,
    );
    const intervalMilliseconds = validateDuration(
      "intervalMilliseconds",
      options.intervalMilliseconds ?? 250,
    );
    throwIfAborted(options.signal);

    const startedAt = this.clock.now();
    const deadline = startedAt + timeoutMilliseconds;
    let attempts = 0;
    let lastObservation = "the server did not respond";

    while (true) {
      throwIfAborted(options.signal);
      const remaining = deadline - this.clock.now();
      if (remaining <= 0) {
        throw timeoutError(
          healthEndpoint,
          timeoutMilliseconds,
          lastObservation,
        );
      }

      attempts += 1;
      const requestController = new AbortController();
      const requestAbortCleanup = forwardAbort(
        options.signal,
        requestController,
      );
      let outcome: GuardedOutcome<ProbeObservation>;
      try {
        outcome = await this.raceWithGuards(
          this.probeOnce(healthEndpoint, requestController.signal),
          remaining,
          options.earlyExit,
          options.signal,
        );
      } finally {
        requestAbortCleanup();
        requestController.abort();
      }

      if (outcome.kind === "earlyExit") {
        throw earlyExitError(healthEndpoint, outcome.exit);
      }
      if (outcome.kind === "aborted") {
        throw outcome.reason;
      }
      if (outcome.kind === "timeout") {
        throw timeoutError(
          healthEndpoint,
          timeoutMilliseconds,
          lastObservation,
        );
      }
      if (outcome.value.ready) {
        return {
          endpoint: healthEndpoint,
          attempts,
          elapsedMilliseconds: Math.max(0, this.clock.now() - startedAt),
        };
      }
      lastObservation = outcome.value.description;

      const pollRemaining = deadline - this.clock.now();
      if (pollRemaining <= 0) {
        throw timeoutError(
          healthEndpoint,
          timeoutMilliseconds,
          lastObservation,
        );
      }
      const pollController = new AbortController();
      let pollOutcome: GuardedOutcome<void>;
      try {
        pollOutcome = await this.raceWithGuards(
          this.clock.sleep(
            Math.min(intervalMilliseconds, pollRemaining),
            pollController.signal,
          ),
          pollRemaining,
          options.earlyExit,
          options.signal,
        );
      } finally {
        pollController.abort();
      }
      if (pollOutcome.kind === "earlyExit") {
        throw earlyExitError(healthEndpoint, pollOutcome.exit);
      }
      if (pollOutcome.kind === "aborted") {
        throw pollOutcome.reason;
      }
      if (pollOutcome.kind === "timeout") {
        throw timeoutError(
          healthEndpoint,
          timeoutMilliseconds,
          lastObservation,
        );
      }
    }
  }

  private async probeOnce(
    endpoint: string,
    signal: AbortSignal,
  ): Promise<ProbeObservation> {
    try {
      const response = await this.fetch(endpoint, { method: "GET", signal });
      if (response.status === 503) {
        await discardResponse(response);
        return { ready: false, description: "HTTP 503 (model loading)" };
      }
      if (response.status !== 200) {
        await discardResponse(response);
        return {
          ready: false,
          description: `HTTP ${response.status}`,
        };
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        await discardResponse(response);
        return {
          ready: false,
          description: "HTTP 200 with an invalid JSON health response",
        };
      }
      if (isObject(body) && body.status === "ok") {
        return { ready: true };
      }

      return {
        ready: false,
        description: "HTTP 200 without status ok",
      };
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason ?? new Error("Health request was cancelled.");
      }
      return {
        ready: false,
        description:
          error instanceof Error
            ? `request failed: ${error.message}`
            : `request failed: ${String(error)}`,
      };
    }
  }

  private async raceWithGuards<T>(
    operation: Promise<T>,
    timeoutMilliseconds: number,
    earlyExit: Promise<HealthProbeEarlyExit> | undefined,
    signal: AbortSignal | undefined,
  ): Promise<GuardedOutcome<T>> {
    const timeoutController = new AbortController();
    const abortWait = createAbortWait(signal);
    const outcomes: Array<Promise<GuardedOutcome<T>>> = [];
    if (earlyExit !== undefined) {
      outcomes.push(
        earlyExit.then((exit) => ({ kind: "earlyExit", exit }) as const),
      );
    }
    outcomes.push(
      operation.then((value) => ({ kind: "value", value }) as const),
      this.clock
        .sleep(timeoutMilliseconds, timeoutController.signal)
        .then(() => ({ kind: "timeout" }) as const),
    );
    if (abortWait !== undefined) {
      outcomes.push(abortWait.promise);
    }

    try {
      return await Promise.race(outcomes);
    } finally {
      timeoutController.abort();
      abortWait?.dispose();
    }
  }
}

async function discardResponse(response: HealthResponse): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A failed best-effort discard must not hide the health observation.
  }
}

export function createHealthProbeUrl(host: string, port: number): string {
  const hostWithoutBrackets = stripIpv6Brackets(host);
  const probeHost =
    hostWithoutBrackets === "0.0.0.0"
      ? "127.0.0.1"
      : hostWithoutBrackets === "::" || hostWithoutBrackets === "0:0:0:0:0:0:0:0"
        ? "::1"
        : hostWithoutBrackets;
  const formattedHost = isIP(probeHost) === 6 ? `[${probeHost}]` : probeHost;
  return new URL(`http://${formattedHost}:${port}/health`).toString();
}

async function defaultHealthFetch(
  endpoint: string,
  options: HealthFetchOptions,
): Promise<HealthResponse> {
  return fetch(endpoint, options);
}

function validateEndpoint(endpoint: string | URL): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch (error) {
    throw new AlriError(`Invalid health endpoint: ${String(endpoint)}`, {
      code: "invalidArguments",
      exitCode: 2,
      cause: error,
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AlriError("Health endpoints must use HTTP or HTTPS.", {
      code: "invalidArguments",
      exitCode: 2,
    });
  }

  return url.toString();
}

function validateDuration(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new AlriError(`${name} must be a positive integer.`, {
      code: "invalidArguments",
      exitCode: 2,
    });
  }

  return value;
}

function timeoutError(
  endpoint: string,
  timeoutMilliseconds: number,
  lastObservation: string,
): AlriError {
  return new AlriError(
    `llama.cpp did not become ready at ${endpoint} within ${timeoutMilliseconds}ms (${lastObservation}).`,
    {
      code: "serverStartFailed",
      hint: "Check the foreground server output for model loading or memory errors.",
    },
  );
}

function portUnavailableError(host: string, port: number, cause: Error): AlriError {
  return new AlriError(
    `Cannot start the model server because ${host}:${port} is unavailable (${cause.message}).`,
    {
      code: "serverStartFailed",
      cause,
      hint: "Stop the process using that address or choose another port.",
    },
  );
}

function earlyExitError(
  endpoint: string,
  result: HealthProbeEarlyExit,
): AlriError {
  const exitDescription =
    result.exitCode === null
      ? `signal ${result.signal ?? "unknown"}`
      : `exit code ${result.exitCode}`;
  return new AlriError(
    `llama.cpp exited with ${exitDescription} before becoming ready at ${endpoint}.`,
    {
      code: "serverStartFailed",
      hint: "Inspect the foreground server output above for the startup error.",
    },
  );
}

function createAbortWait(
  signal: AbortSignal | undefined,
):
  | {
      readonly promise: Promise<GuardedOutcome<never>>;
      readonly dispose: () => void;
    }
  | undefined {
  if (signal === undefined) {
    return undefined;
  }
  if (signal.aborted) {
    return {
      promise: Promise.resolve({
        kind: "aborted",
        reason: signal.reason ?? new Error("Health probe was cancelled."),
      }),
      dispose: () => undefined,
    };
  }
  const listenerState: { listener?: () => void } = {};
  const promise = new Promise<GuardedOutcome<never>>((resolvePromise) => {
    const listener = (): void => {
      resolvePromise({
        kind: "aborted",
        reason: signal.reason ?? new Error("Health probe was cancelled."),
      });
    };
    listenerState.listener = listener;
    signal.addEventListener("abort", listener, { once: true });
  });

  return {
    promise,
    dispose: () => {
      if (listenerState.listener !== undefined) {
        signal.removeEventListener("abort", listenerState.listener);
      }
    },
  };
}

function forwardAbort(
  signal: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  if (signal === undefined) {
    return () => undefined;
  }
  if (signal.aborted) {
    controller.abort(signal.reason);
    return () => undefined;
  }
  const abort = (): void => {
    controller.abort(signal.reason);
  };
  signal.addEventListener("abort", abort, { once: true });
  return () => {
    signal.removeEventListener("abort", abort);
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Health probe was cancelled.");
  }
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleepWithSignal(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason ?? new Error("Sleep was cancelled."));
      return;
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const abort = (): void => {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
      signal?.removeEventListener("abort", abort);
      rejectPromise(signal?.reason ?? new Error("Sleep was cancelled."));
    };
    const finish = (): void => {
      signal?.removeEventListener("abort", abort);
      resolvePromise();
    };
    timeout = setTimeout(finish, milliseconds);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
