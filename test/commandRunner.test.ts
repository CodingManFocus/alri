import assert from "node:assert/strict";
import test from "node:test";

import { CommandRunner } from "../src/infrastructure/process/commandRunner.js";
import {
  createDescendantProcessFixture,
  waitForProcessToStop,
} from "./processTreeTestSupport.js";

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

test("uses an injected base environment and allows bounded command overrides", async () => {
  const runner = new CommandRunner({
    environment: {
      ...process.env,
      ALRI_RUNNER_BASE: "base",
      ALRI_RUNNER_OVERRIDE: "base",
    },
  });
  const result = await runner.run({
    executablePath: process.execPath,
    arguments: [
      "-e",
      "process.stdout.write(JSON.stringify({ base: process.env.ALRI_RUNNER_BASE, override: process.env.ALRI_RUNNER_OVERRIDE }))",
    ],
    environment: { ALRI_RUNNER_OVERRIDE: "command" },
  });

  assert.deepEqual(JSON.parse(result.stdout), {
    base: "base",
    override: "command",
  });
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

test(
  "force-kills the whole POSIX process group after a timeout",
  { skip: process.platform === "win32" },
  async () => {
    const fixture = await createDescendantProcessFixture();
    try {
      const runner = new CommandRunner();
      const rejection = assert.rejects(
        runner.run(fixture.command, {
          terminationGraceMilliseconds: 50,
          timeoutMilliseconds: 500,
        }),
        /timed out/u,
      );
      const { descendantProcessId } = await fixture.readProcessIds();

      await rejection;
      await waitForProcessToStop(descendantProcessId);
    } finally {
      await fixture.dispose();
    }
  },
);

test(
  "preserves an abort reason and terminates the whole POSIX process group",
  { skip: process.platform === "win32" },
  async () => {
    const fixture = await createDescendantProcessFixture();
    try {
      const runner = new CommandRunner();
      const controller = new AbortController();
      const cancellationReason = new Error("caller cancellation reason");
      const result = runner.run(fixture.command, {
        signal: controller.signal,
        terminationGraceMilliseconds: 50,
        timeoutMilliseconds: 10_000,
      });
      const { descendantProcessId } = await fixture.readProcessIds();

      controller.abort(cancellationReason);
      await assert.rejects(result, (error: unknown) => {
        assert.equal(error, cancellationReason);
        return true;
      });
      await waitForProcessToStop(descendantProcessId);
    } finally {
      await fixture.dispose();
    }
  },
);
