import assert from "node:assert/strict";
import test from "node:test";

import { CommandRunner } from "../src/infrastructure/process/commandRunner.js";

test("runs commands without a shell and captures output", async () => {
  const runner = new CommandRunner();
  const result = await runner.run({
    executablePath: process.execPath,
    arguments: ["-e", "process.stdout.write('ready')"],
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "ready");
  assert.equal(result.stderr, "");
});

test("rejects commands that exceed their timeout", async () => {
  const runner = new CommandRunner();

  await assert.rejects(
    runner.run(
      {
        executablePath: process.execPath,
        arguments: ["-e", "setTimeout(() => {}, 10_000)"],
      },
      { timeoutMilliseconds: 25 },
    ),
    /timed out/u,
  );
});

test("force-kills a command that ignores graceful timeout termination", async () => {
  const runner = new CommandRunner();
  const startedAt = Date.now();

  await assert.rejects(
    runner.run(
      {
        executablePath: process.execPath,
        arguments: [
          "-e",
          "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
        ],
      },
      { timeoutMilliseconds: 25, terminationGraceMilliseconds: 25 },
    ),
    /timed out/u,
  );
  assert.ok(Date.now() - startedAt < 2_000);
});

test("does not spawn when cancellation already happened", async () => {
  const runner = new CommandRunner();
  const controller = new AbortController();
  controller.abort(new Error("cancelled before start"));

  await assert.rejects(
    runner.run(
      {
        executablePath: process.execPath,
        arguments: ["-e", "process.exit(99)"],
      },
      { signal: controller.signal },
    ),
    /cancelled before start/u,
  );
});
