import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import {
  parseModelRegistryDocument,
  type ModelRecord,
} from "../src/domain/model.js";
import { ModelRegistry } from "../src/infrastructure/model/modelRegistry.js";

test("stores a strict model registry atomically", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const registry = new ModelRegistry(directory);
  const record = createLocalRecord("demo", join(directory, "demo.gguf"));

  assert.equal(await registry.get("toString"), undefined);

  await registry.storeModel(record);

  assert.deepEqual(await registry.list(), [record]);
  const stored: unknown = JSON.parse(
    await readFile(join(directory, "registry.json"), "utf8"),
  );
  assert.deepEqual(parseModelRegistryDocument(stored), {
    schemaVersion: 1,
    models: { demo: record },
  });
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.endsWith(".tmp")),
    [],
  );
});

test("rejects alias collisions unless force is explicit", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const registry = new ModelRegistry(directory);
  const first = createLocalRecord("demo", join(directory, "first.gguf"));
  const second = createLocalRecord("demo", join(directory, "second.gguf"));
  await registry.storeModel(first);

  await assert.rejects(
    registry.storeModel(second),
    (error: unknown) => {
      assertAlriError(error, "invalidArguments");
      assert.match(error.message, /already registered/u);
      return true;
    },
  );
  assert.deepEqual(await registry.list(), [first]);

  await registry.storeModel(second, { force: true });
  assert.deepEqual(await registry.list(), [second]);
});

test("rejects unknown registry fields and incomplete managed records", async (context) => {
  const directory = await createTemporaryDirectory(context);
  await writeFile(
    join(directory, "registry.json"),
    `${JSON.stringify({ schemaVersion: 1, models: {}, extra: true })}\n`,
  );

  await assert.rejects(
    new ModelRegistry(directory).list(),
    (error: unknown) => {
      assertAlriError(error, "stateInvalid");
      assert.match(error.message, /must contain exactly/u);
      return true;
    },
  );

  const incompleteRecord: Record<string, unknown> = {
    ...createLocalRecord("remote", "/models/remote.gguf"),
    sourceKind: "http",
    source: "https://example.test/remote.gguf",
    managed: true,
  };
  delete incompleteRecord.sha256;
  assert.throws(
    () =>
      parseModelRegistryDocument({
        schemaVersion: 1,
        models: { remote: incompleteRecord },
      }),
    /must contain exactly/u,
  );
});

function createLocalRecord(name: string, filePath: string): ModelRecord {
  return {
    schemaVersion: 1,
    name,
    sourceKind: "local",
    source: filePath,
    localPath: filePath,
    managed: false,
    sha256: "0".repeat(64),
    byteLength: 8,
    ggufVersion: 3,
    registeredAt: "2026-08-04T00:00:00.000Z",
  };
}

async function createTemporaryDirectory(
  context: test.TestContext,
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "alri-model-registry-"));
  context.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function assertAlriError(
  error: unknown,
  code: AlriError["code"],
): asserts error is AlriError {
  assert.ok(error instanceof AlriError);
  assert.equal(error.code, code);
}
