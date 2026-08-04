import assert from "node:assert/strict";
import test from "node:test";

import { assertSuccessfulForegroundProcess } from "../src/application/foregroundProcessExit.js";
import { AlriError } from "../src/domain/errors.js";

test("preserves a forwarded SIGINT even when the child exits zero", () => {
  assert.throws(
    () =>
      assertSuccessfulForegroundProcess(
        { exitCode: 0, signal: null, forwardedSignal: "SIGINT" },
        { description: "llama.cpp quantize", failureCode: "unexpected" },
      ),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "cancelled" &&
      error.exitCode === 130,
  );
});

test("maps a child termination signal to a nonzero process status", () => {
  assert.throws(
    () =>
      assertSuccessfulForegroundProcess(
        { exitCode: null, signal: "SIGTERM" },
        { description: "vLLM server", failureCode: "serverStartFailed" },
      ),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "serverStartFailed" &&
      error.exitCode === 143,
  );
});

test("accepts only a normal zero exit", () => {
  assert.doesNotThrow(() =>
    assertSuccessfulForegroundProcess(
      { exitCode: 0, signal: null },
      { description: "llama.cpp server", failureCode: "serverStartFailed" },
    ),
  );
});
