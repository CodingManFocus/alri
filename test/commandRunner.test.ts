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
