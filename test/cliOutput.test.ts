import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";

import { CliOutput } from "../src/cli/output.js";

const ansiPattern = /\u001B\[[0-9;]*m/u;

test("adds restrained colors and the ALRI banner in an interactive terminal", () => {
  const stdout = captureStream();
  const stderr = captureStream();
  const output = new CliOutput({
    json: false,
    stdout: stdout.stream,
    stderr: stderr.stream,
    interactive: true,
    color: true,
  });

  output.banner();
  output.help("ALRI tools\n\nCommands:\n  doctor  Inspect the system");
  output.success("Ready.");
  output.failure("Broken.", "unexpected", "Try again.");

  assert.match(stdout.value(), /_\s+_\s+____\s+___/u);
  assert.match(stdout.value(), /\u001B\[1;36m/u);
  assert.match(stdout.value(), /\u001B\[32mReady\./u);
  assert.match(stderr.value(), /\u001B\[31merror:/u);
  assert.match(stderr.value(), /\u001B\[36mhint:/u);
});

test("keeps redirected output byte-compatible and omits decorative banners", () => {
  const stdout = captureStream();
  const stderr = captureStream();
  const output = new CliOutput({
    json: false,
    stdout: stdout.stream,
    stderr: stderr.stream,
    interactive: false,
  });

  output.banner();
  output.help("ALRI tools\n\nCommands:");
  output.success("Ready.");
  output.failure("Broken.", "unexpected", "Try again.");

  assert.equal(stdout.value(), "ALRI tools\n\nCommands:\nReady.\n");
  assert.equal(stderr.value(), "error: Broken.\nhint: Try again.\n");
  assert.doesNotMatch(stdout.value(), ansiPattern);
  assert.doesNotMatch(stderr.value(), ansiPattern);
});

test("honors NO_COLOR while retaining a plain interactive banner", () => {
  const stdout = captureStream();
  const output = new CliOutput({
    json: false,
    stdout: stdout.stream,
    interactive: true,
    environment: { NO_COLOR: "" },
  });

  output.banner();
  output.success("Ready.");

  assert.match(stdout.value(), /_\s+_\s+____\s+___/u);
  assert.doesNotMatch(stdout.value(), ansiPattern);
});

test("never emits decoration or ANSI sequences in JSON mode", () => {
  const stdout = captureStream();
  const output = new CliOutput({
    json: true,
    stdout: stdout.stream,
    interactive: true,
    color: true,
  });

  output.banner();
  output.success("Ready.", { value: 1 });

  assert.deepEqual(JSON.parse(stdout.value()), {
    ok: true,
    message: "Ready.",
    value: 1,
  });
  assert.doesNotMatch(stdout.value(), ansiPattern);
});

function captureStream(): {
  readonly stream: NodeJS.WriteStream;
  readonly value: () => string;
} {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  }) as NodeJS.WriteStream;
  return { stream, value: () => chunks.join("") };
}
