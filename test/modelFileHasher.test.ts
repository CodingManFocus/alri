import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { calculateFileSha256 } from "../src/infrastructure/model/modelFileHasher.js";

test("cancels an in-flight model hash with the caller's reason", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "alri-model-hasher-"));
  context.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const filePath = join(directory, "model.gguf");
  await writeFile(filePath, Buffer.alloc(1024 * 1024, 1));
  const controller = new AbortController();
  const reason = new Error("stop hashing");

  const hashing = calculateFileSha256(filePath, controller.signal);
  controller.abort(reason);

  await assert.rejects(hashing, (error: unknown) => error === reason);
});

test("does not open a model file when hashing is already cancelled", async () => {
  const controller = new AbortController();
  const reason = new Error("already stopped");
  controller.abort(reason);

  await assert.rejects(
    calculateFileSha256("/path/that/does/not/exist.gguf", controller.signal),
    (error: unknown) => error === reason,
  );
});
