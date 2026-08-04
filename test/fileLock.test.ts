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

test("recovers a recent lock immediately when its owner is dead", async () => {
  const directory = await mkdtemp(join(tmpdir(), "alri-lock-"));
  const lockPath = join(directory, "install.lock");
  await writeFile(
    lockPath,
    JSON.stringify({
      token: "dead-owner",
      processId: 999_998,
      createdAt: "2026-08-04T00:00:00.000Z",
    }),
  );

  const lock = await FileLock.acquire(lockPath, {
    now: () => new Date("2026-08-04T00:00:01.000Z"),
    isProcessAlive: () => false,
  });
  await lock.release();
});

test("does not steal an old lock from a live owner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "alri-lock-"));
  const lockPath = join(directory, "install.lock");
  await writeFile(
    lockPath,
    JSON.stringify({
      token: "live-owner",
      processId: 42,
      createdAt: "2020-01-01T00:00:00.000Z",
    }),
  );

  await assert.rejects(
    FileLock.acquire(lockPath, {
      now: () => new Date("2026-08-04T00:00:00.000Z"),
      isProcessAlive: () => true,
      staleAfterMilliseconds: 1,
    }),
    /Another ALRI operation holds/u,
  );
});

test("serializes concurrent recovery so only one caller owns the lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "alri-lock-"));
  const lockPath = join(directory, "install.lock");
  await writeFile(
    lockPath,
    JSON.stringify({
      token: "dead-owner",
      processId: 999_997,
      createdAt: "2026-08-04T00:00:00.000Z",
    }),
  );
  const options = {
    now: () => new Date("2026-08-04T00:00:01.000Z"),
    isProcessAlive: (processId: number) => processId === process.pid,
  };

  const results = await Promise.allSettled([
    FileLock.acquire(lockPath, options),
    FileLock.acquire(lockPath, options),
  ]);
  const acquired = results.filter(
    (result): result is PromiseFulfilledResult<FileLock> =>
      result.status === "fulfilled",
  );
  const rejected = results.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  assert.equal(acquired.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(String(rejected[0]?.reason), /Another ALRI/u);
  assert.match(await readFile(lockPath, "utf8"), /"processId"/u);

  await acquired[0]?.value.release();
  await assert.rejects(readFile(lockPath), { code: "ENOENT" });
});
