import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import {
  withProcessCancellation,
  type CancellationSignalSource,
} from "../src/infrastructure/process/processCancellation.js";

test("aborts an operation on the first process signal and removes listeners", async () => {
  const signals = new EventEmitter();
  let receivedSignal: AbortSignal | undefined;
  const result = withProcessCancellation(
    async (signal) => {
      receivedSignal = signal;
      return await new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    },
    { signalSource: signals as CancellationSignalSource },
  );

  signals.emit("SIGINT");
  await assert.rejects(
    result,
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "cancelled" &&
      error.exitCode === 130,
  );
  assert.equal(receivedSignal?.aborted, true);
  assert.equal(signals.listenerCount("SIGINT"), 0);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
});

test("removes listeners after a successful operation", async () => {
  const signals = new EventEmitter();
  const value = await withProcessCancellation(async () => 42, {
    signalSource: signals as CancellationSignalSource,
  });

  assert.equal(value, 42);
  assert.equal(signals.listenerCount("SIGINT"), 0);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
});
