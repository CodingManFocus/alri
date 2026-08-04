import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import {
  ManagedEndpointLeaseManager,
  normalizeManagedEndpoint,
} from "../src/infrastructure/managedEndpointLease.js";

test("normalizes equivalent managed endpoint hosts", () => {
  assert.deepEqual(normalizeManagedEndpoint("LOCALHOST.", 8080), {
    host: "localhost",
    port: 8080,
  });
  assert.deepEqual(normalizeManagedEndpoint("[0:0:0:0:0:0:0:1]", 8080), {
    host: "::1",
    port: 8080,
  });
});

test("serializes normalized host and port leases until release", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "alri-endpoint-state-"));
  try {
    const firstManager = new ManagedEndpointLeaseManager(stateDirectory);
    const secondManager = new ManagedEndpointLeaseManager(stateDirectory);
    const firstLease = await firstManager.acquire("LOCALHOST.", 8080);

    await assert.rejects(
      secondManager.acquire("localhost", 8080),
      (error: unknown) =>
        error instanceof AlriError &&
        error.code === "serverStartFailed" &&
        /owns localhost:8080/u.test(error.message),
    );

    await firstLease.release();
    const replacementLease = await secondManager.acquire("localhost", 8080);
    await replacementLease.release();
  } finally {
    await rm(stateDirectory, { force: true, recursive: true });
  }
});
