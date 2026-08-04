import assert from "node:assert/strict";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import test from "node:test";

import {
  HttpReadinessProbe,
  type HttpReadinessProbeClock,
  type HttpReadinessResponse,
} from "../src/infrastructure/http/readinessProbe.js";

test("retries non-2xx responses and accepts a bodyless HTTP 204", async () => {
  const clock = new ManualClock();
  let fetchCount = 0;
  let cancelledBodies = 0;
  const probe = new HttpReadinessProbe({
    clock,
    fetch: async (_endpoint, options) => {
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "manual");
      fetchCount += 1;
      if (fetchCount === 1) {
        return response(503, () => {
          cancelledBodies += 1;
        });
      }
      return { status: 204, body: null };
    },
  });

  const readiness = probe.waitForReady("http://127.0.0.1:30000/health", {
    timeoutMilliseconds: 500,
    intervalMilliseconds: 100,
  });
  await waitForImmediate();

  assert.equal(fetchCount, 1);
  assert.equal(cancelledBodies, 1);
  clock.advance(100);
  const result = await readiness;

  assert.deepEqual(result, {
    endpoint: "http://127.0.0.1:30000/health",
    attempts: 2,
    elapsedMilliseconds: 100,
  });
});

test("only accepts statuses within the 2xx boundaries", async () => {
  const clock = new ManualClock();
  const statuses = [199, 302, 299];
  const probe = new HttpReadinessProbe({
    clock,
    fetch: async () => ({ status: statuses.shift() ?? 500 }),
  });
  const readiness = probe.waitForReady("https://runtime.example/ready", {
    timeoutMilliseconds: 200,
    intervalMilliseconds: 25,
  });
  await waitForImmediate();

  clock.advance(25);
  await waitForImmediate();
  clock.advance(25);
  const result = await readiness;

  assert.equal(result.attempts, 3);
  assert.equal(result.elapsedMilliseconds, 50);
});

test("retries transient request failures", async () => {
  const clock = new ManualClock();
  let fetchCount = 0;
  const probe = new HttpReadinessProbe({
    clock,
    fetch: async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        throw new Error("connection refused");
      }
      return { status: 200 };
    },
  });
  const readiness = probe.waitForReady("http://localhost:8000/health", {
    timeoutMilliseconds: 300,
    intervalMilliseconds: 50,
  });
  await waitForImmediate();

  clock.advance(50);

  assert.equal((await readiness).attempts, 2);
});

test("times out a fetch that ignores abort and cancels its request", async () => {
  const clock = new ManualClock();
  let requestSignal: AbortSignal | undefined;
  const probe = new HttpReadinessProbe({
    clock,
    fetch: async (_endpoint, options) => {
      requestSignal = options.signal;
      return new Promise<HttpReadinessResponse>(() => undefined);
    },
  });
  const readiness = probe.waitForReady("http://127.0.0.1:8000/health", {
    timeoutMilliseconds: 250,
    intervalMilliseconds: 50,
  });
  await waitForImmediate();

  clock.advance(250);

  await assert.rejects(readiness, /within 250ms/u);
  assert.equal(requestSignal?.aborted, true);
});

test("propagates cancellation even when fetch ignores abort", async () => {
  const clock = new ManualClock();
  const cancellation = new Error("cancel readiness");
  const controller = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const probe = new HttpReadinessProbe({
    clock,
    fetch: async (_endpoint, options) => {
      requestSignal = options.signal;
      return new Promise<HttpReadinessResponse>(() => undefined);
    },
  });
  const readiness = probe.waitForReady("http://127.0.0.1:8000/health", {
    timeoutMilliseconds: 1_000,
    intervalMilliseconds: 50,
    signal: controller.signal,
  });
  await waitForImmediate();

  controller.abort(cancellation);

  await assert.rejects(readiness, (error: unknown) => error === cancellation);
  assert.equal(requestSignal?.aborted, true);
  assert.equal(requestSignal?.reason, cancellation);
});

test("does not fetch when cancellation has already happened", async () => {
  const cancellation = new Error("already cancelled");
  const controller = new AbortController();
  controller.abort(cancellation);
  let fetchCount = 0;
  const probe = new HttpReadinessProbe({
    fetch: async () => {
      fetchCount += 1;
      return { status: 200 };
    },
  });

  await assert.rejects(
    probe.waitForReady("http://127.0.0.1:8000/health", {
      signal: controller.signal,
    }),
    (error: unknown) => error === cancellation,
  );
  assert.equal(fetchCount, 0);
});

test("reports an owned process that exits before readiness", async () => {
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
  let requestSignal: AbortSignal | undefined;
  const probe = new HttpReadinessProbe({
    clock,
    fetch: async (_endpoint, options) => {
      requestSignal = options.signal;
      return new Promise<HttpReadinessResponse>(() => undefined);
    },
  });
  const readiness = probe.waitForReady("http://127.0.0.1:8000/health", {
    timeoutMilliseconds: 1_000,
    intervalMilliseconds: 50,
    earlyExit,
  });
  await waitForImmediate();

  resolveExit({ exitCode: 23, signal: null });

  await assert.rejects(readiness, /exit code 23 before becoming ready/u);
  assert.equal(requestSignal?.aborted, true);
});

test("rejects invalid endpoints and timer durations before fetching", async () => {
  let fetchCount = 0;
  const probe = new HttpReadinessProbe({
    fetch: async () => {
      fetchCount += 1;
      return { status: 200 };
    },
  });

  await assert.rejects(probe.waitForReady("file:///tmp/health"), /HTTP or HTTPS/u);
  await assert.rejects(
    probe.waitForReady("http://127.0.0.1:8000/health", {
      timeoutMilliseconds: 0,
    }),
    /positive integer/u,
  );
  assert.equal(fetchCount, 0);
});

function response(status: number, cancel: () => void): HttpReadinessResponse {
  return {
    status,
    body: { cancel },
  };
}

interface ManualTimer {
  readonly dueAt: number;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly signal: AbortSignal | undefined;
  readonly abort: () => void;
}

class ManualClock implements HttpReadinessProbeClock {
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
