import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";

import { CliOutput } from "../src/cli/output.js";
import { ProgressRenderer } from "../src/cli/progressRenderer.js";

test("throttles byte progress while preserving start and completion", () => {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  }) as NodeJS.WriteStream;
  let now = 1;
  const renderer = new ProgressRenderer(
    new CliOutput({ json: false, stdout: stream, stderr: stream }),
    {
      minimumByteStep: 100,
      minimumTimeStepMilliseconds: 1_000,
      now: () => now,
    },
  );

  renderer.report({
    stage: "download",
    message: "Downloading.",
    completedBytes: 0,
    totalBytes: 200,
  });
  renderer.report({
    stage: "download",
    message: "Downloading.",
    completedBytes: 50,
    totalBytes: 200,
  });
  now = 2;
  renderer.report({
    stage: "download",
    message: "Downloading.",
    completedBytes: 200,
    totalBytes: 200,
  });

  assert.equal(chunks.length, 2);
  assert.match(chunks[0] ?? "", /0 B \/ 200 B/u);
  assert.match(chunks[1] ?? "", /200 B \/ 200 B/u);
});
