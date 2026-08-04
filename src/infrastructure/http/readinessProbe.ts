import { AlriError } from "../../domain/errors.js";

export interface HttpReadinessResponse {
  readonly status: number;
  readonly body?:
    | {
        cancel(): Promise<void> | void;
      }
    | null;
}

export interface HttpReadinessFetchOptions {
  readonly method: "GET";
  readonly redirect: "manual";
  readonly signal: AbortSignal;
}

export type HttpReadinessFetch = (
  endpoint: string,
  options: HttpReadinessFetchOptions,
) => Promise<HttpReadinessResponse>;

export interface HttpReadinessProbeClock {
  now(): number;
  sleep(milliseconds: number, signal?: AbortSignal): Promise<void>;
}

export interface HttpReadinessProbeEarlyExit {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface HttpReadinessProbeOptions {
  readonly timeoutMilliseconds?: number;
  readonly intervalMilliseconds?: number;
  readonly signal?: AbortSignal;
  readonly earlyExit?: Promise<HttpReadinessProbeEarlyExit>;
}

export interface HttpReadinessProbeResult {
  readonly endpoint: string;
  readonly attempts: number;
  readonly elapsedMilliseconds: number;
}

export interface HttpReadinessProbeDependencies {
  readonly fetch?: HttpReadinessFetch;
  readonly clock?: HttpReadinessProbeClock;
}

type ProbeObservation =
  | { readonly ready: true }
  | { readonly ready: false; readonly description: string };

type GuardedOutcome<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "timeout" }
  | { readonly kind: "earlyExit"; readonly exit: HttpReadinessProbeEarlyExit }
  | { readonly kind: "aborted"; readonly reason: unknown };

const defaultClock: HttpReadinessProbeClock = {
  now: () => performance.now(),
  sleep: sleepWithSignal,
};

const maximumTimerMilliseconds = 2_147_483_647;

export class HttpReadinessProbe {
  private readonly fetch: HttpReadinessFetch;
  private readonly clock: HttpReadinessProbeClock;

  public constructor(dependencies: HttpReadinessProbeDependencies = {}) {
    this.fetch = dependencies.fetch ?? defaultReadinessFetch;
    this.clock = dependencies.clock ?? defaultClock;
  }

  public async waitForReady(
    endpoint: string | URL,
    options: HttpReadinessProbeOptions = {},
  ): Promise<HttpReadinessProbeResult> {
    const readinessEndpoint = validateEndpoint(endpoint);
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
        throw readinessTimeoutError(
          readinessEndpoint,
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
          this.probeOnce(readinessEndpoint, requestController.signal),
          remaining,
          options.earlyExit,
          options.signal,
        );
      } finally {
        requestAbortCleanup();
        requestController.abort();
      }

      if (outcome.kind === "earlyExit") {
        throw readinessEarlyExitError(readinessEndpoint, outcome.exit);
      }
      if (outcome.kind === "aborted") {
        throw outcome.reason;
      }
      if (outcome.kind === "timeout") {
        throw readinessTimeoutError(
          readinessEndpoint,
          timeoutMilliseconds,
          lastObservation,
        );
      }
      if (outcome.value.ready) {
        throwIfAborted(options.signal);
        return {
          endpoint: readinessEndpoint,
          attempts,
          elapsedMilliseconds: Math.max(0, this.clock.now() - startedAt),
        };
      }
      lastObservation = outcome.value.description;

      const pollRemaining = deadline - this.clock.now();
      if (pollRemaining <= 0) {
        throw readinessTimeoutError(
          readinessEndpoint,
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
        throw readinessEarlyExitError(readinessEndpoint, pollOutcome.exit);
      }
      if (pollOutcome.kind === "aborted") {
        throw pollOutcome.reason;
      }
      if (pollOutcome.kind === "timeout") {
        throw readinessTimeoutError(
          readinessEndpoint,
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
      const response = await this.fetch(endpoint, {
        method: "GET",
        redirect: "manual",
        signal,
      });
      throwIfAborted(signal);
      await discardResponse(response);
      throwIfAborted(signal);

      if (response.status >= 200 && response.status < 300) {
        return { ready: true };
      }
      return {
        ready: false,
        description: `HTTP ${response.status}`,
      };
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason ?? new Error("Readiness request was cancelled.");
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
    earlyExit: Promise<HttpReadinessProbeEarlyExit> | undefined,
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

async function defaultReadinessFetch(
  endpoint: string,
  options: HttpReadinessFetchOptions,
): Promise<HttpReadinessResponse> {
  return fetch(endpoint, options);
}

async function discardResponse(response: HttpReadinessResponse): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A failed best-effort discard must not hide the readiness observation.
  }
}

function validateEndpoint(endpoint: string | URL): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch (error) {
    throw new AlriError(`Invalid readiness endpoint: ${String(endpoint)}`, {
      code: "invalidArguments",
      exitCode: 2,
      cause: error,
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AlriError("Readiness endpoints must use HTTP or HTTPS.", {
      code: "invalidArguments",
      exitCode: 2,
    });
  }
  return url.toString();
}

function validateDuration(name: string, value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > maximumTimerMilliseconds
  ) {
    throw new AlriError(
      `${name} must be a positive integer no greater than ${maximumTimerMilliseconds}.`,
      {
        code: "invalidArguments",
        exitCode: 2,
      },
    );
  }
  return value;
}

function readinessTimeoutError(
  endpoint: string,
  timeoutMilliseconds: number,
  lastObservation: string,
): AlriError {
  return new AlriError(
    `Server did not become ready at ${endpoint} within ${timeoutMilliseconds}ms (${lastObservation}).`,
    {
      code: "serverStartFailed",
      hint: "Inspect the foreground server output for startup or model loading errors.",
    },
  );
}

function readinessEarlyExitError(
  endpoint: string,
  result: HttpReadinessProbeEarlyExit,
): AlriError {
  const exitDescription =
    result.exitCode === null
      ? `signal ${result.signal ?? "unknown"}`
      : `exit code ${result.exitCode}`;
  return new AlriError(
    `Server process exited with ${exitDescription} before becoming ready at ${endpoint}.`,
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
        reason: signal.reason ?? new Error("Readiness probe was cancelled."),
      }),
      dispose: () => undefined,
    };
  }
  const listenerState: { listener?: () => void } = {};
  const promise = new Promise<GuardedOutcome<never>>((resolvePromise) => {
    const listener = (): void => {
      resolvePromise({
        kind: "aborted",
        reason: signal.reason ?? new Error("Readiness probe was cancelled."),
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
    throw signal.reason ?? new Error("Readiness probe was cancelled.");
  }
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
