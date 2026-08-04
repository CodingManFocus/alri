import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { FileLock } from "../src/infrastructure/fileLock.js";

test("acquires and releases a lock file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "alri-lock-"));
  const lockPath = join(directory, "install.lock");
  const lock = await FileLock.acquire(lockPath);

  assert.match(await readFile(lockPath, "utf8"), /"processId"/u);
  await lock.release();
  await assert.rejects(readFile(lockPath), { code: "ENOENT" });
});

test("only removes a stale lock owned by a dead process", async () => {
  const directory = await mkdtemp(join(tmpdir(), "alri-lock-"));
  const lockPath = join(directory, "install.lock");
  await writeFile(
    lockPath,
    JSON.stringify({
      token: "old",
      processId: 999_999,
      createdAt: "2020-01-01T00:00:00.000Z",
    }),
  );

  const lock = await FileLock.acquire(lockPath, {
    now: () => new Date("2026-08-04T00:00:00.000Z"),
    isProcessAlive: () => false,
    staleAfterMilliseconds: 1,
  });
  await lock.release();
});
