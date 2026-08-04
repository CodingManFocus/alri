import assert from "node:assert/strict";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import test from "node:test";

import {
  createHealthProbeUrl,
  HealthProbe,
  type HealthProbeClock,
  type HealthResponse,
} from "../src/infrastructure/http/healthProbe.js";

test("treats 503 as loading and only status ok on HTTP 200 as ready", async () => {
  const clock = new ManualClock();
  let fetchCount = 0;
  let cancelledBodies = 0;
  const probe = new HealthProbe({
    clock,
    fetch: async (_endpoint, options) => {
      assert.equal(options.method, "GET");
      fetchCount += 1;
      if (fetchCount === 1) {
        return response(503, {}, () => {
          cancelledBodies += 1;
        });
      }
      return response(200, { status: "ok" });
    },
  });

  const readiness = probe.waitForReady("http://127.0.0.1:8080/health", {
    timeoutMilliseconds: 500,
    intervalMilliseconds: 100,
  });
  await waitForImmediate();
  assert.equal(fetchCount, 1);
  assert.equal(cancelledBodies, 1);

  clock.advance(100);
  const result = await readiness;

  assert.equal(result.attempts, 2);
  assert.equal(result.elapsedMilliseconds, 100);
});

test("does not accept HTTP 200 without the documented status", async () => {
  const clock = new ManualClock();
  const probe = new HealthProbe({
    clock,
    fetch: async () => response(200, { status: "loading" }),
  });
  const readiness = probe.waitForReady("http://127.0.0.1:8080/health", {
    timeoutMilliseconds: 300,
    intervalMilliseconds: 50,
  });
  await waitForImmediate();

  clock.advance(300);

  await assert.rejects(readiness, /without status ok/u);
});

test("times out a fetch that never settles using the injected clock", async () => {
  const clock = new ManualClock();
  const probe = new HealthProbe({
    clock,
    fetch: async () => new Promise<HealthResponse>(() => undefined),
  });
  const readiness = probe.waitForReady("http://127.0.0.1:8080/health", {
    timeoutMilliseconds: 250,
    intervalMilliseconds: 50,
  });
  await waitForImmediate();

  clock.advance(250);

  await assert.rejects(readiness, /within 250ms/u);
});

test("reports a child process that exits before readiness", async () => {
  const clock = new ManualClock();
  let resolveExit: (
    result: { exitCode: number | null; signal: NodeJS.Signals | null },
  ) => void = () => undefined;
  const earlyExit = new Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
  }>((resolvePromise) => {
    resolveExit = resolvePromise;
  });
  const probe = new HealthProbe({
    clock,
    fetch: async () => new Promise<HealthResponse>(() => undefined),
  });
  const readiness = probe.waitForReady("http://127.0.0.1:8080/health", {
    timeoutMilliseconds: 1_000,
    intervalMilliseconds: 50,
    earlyExit,
  });
  await waitForImmediate();

  resolveExit({ exitCode: 17, signal: null });

  await assert.rejects(readiness, /exit code 17 before becoming ready/u);
});

test("cancels a pending probe even when the injected fetch ignores abort", async () => {
  const clock = new ManualClock();
  const cancellation = new Error("cancel health wait");
  const controller = new AbortController();
  const probe = new HealthProbe({
    clock,
    fetch: async () => new Promise<HealthResponse>(() => undefined),
  });
  const readiness = probe.waitForReady("http://127.0.0.1:8080/health", {
    timeoutMilliseconds: 1_000,
    intervalMilliseconds: 50,
    signal: controller.signal,
  });
  await waitForImmediate();

  controller.abort(cancellation);

  await assert.rejects(readiness, (error: unknown) => error === cancellation);
});

test("uses a loopback address to probe wildcard binds", () => {
  assert.equal(
    createHealthProbeUrl("0.0.0.0", 8080),
    "http://127.0.0.1:8080/health",
  );
  assert.equal(
    createHealthProbeUrl("::", 9090),
    "http://[::1]:9090/health",
  );
});

function response(
  status: number,
  body: unknown,
  cancel: () => void = () => undefined,
): HealthResponse {
  return {
    status,
    body: { cancel },
    json: async () => body,
  };
}

interface ManualTimer {
  readonly dueAt: number;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly signal: AbortSignal | undefined;
  readonly abort: () => void;
}

class ManualClock implements HealthProbeClock {
  private currentTime = 0;
  private readonly timers: ManualTimer[] = [];

  public now(): number {
    return this.currentTime;
  }

  public sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolvePromise, rejectPromise) => {
      if (signal?.aborted) {
        rejectPromise(signal.reason ?? new Error("cancelled"));
        return;
      }
      let timer: ManualTimer;
      const abort = (): void => {
        this.remove(timer);
        rejectPromise(signal?.reason ?? new Error("cancelled"));
      };
      timer = {
        dueAt: this.currentTime + milliseconds,
        resolve: resolvePromise,
        reject: rejectPromise,
        signal,
        abort,
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.timers.push(timer);
    });
  }

  public advance(milliseconds: number): void {
    this.currentTime += milliseconds;
    for (const timer of [...this.timers]) {
      if (timer.dueAt <= this.currentTime) {
        this.remove(timer);
        timer.resolve();
      }
    }
  }

  private remove(timer: ManualTimer): void {
    const index = this.timers.indexOf(timer);
    if (index >= 0) {
      this.timers.splice(index, 1);
    }
    timer.signal?.removeEventListener("abort", timer.abort);
  }
}
