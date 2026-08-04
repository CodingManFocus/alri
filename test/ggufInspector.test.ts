import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { GgufInspector } from "../src/infrastructure/model/ggufInspector.js";

test("reads a GGUF header", async () => {
  const directory = await mkdtemp(join(tmpdir(), "alri-gguf-"));
  const filePath = join(directory, "model.gguf");
  const header = Buffer.alloc(24);
  header.write("GGUF", 0, "ascii");
  header.writeUInt32LE(3, 4);
  await writeFile(filePath, header);

  const info = await new GgufInspector().inspect(filePath);

  assert.equal(info.version, 3);
  assert.equal(info.byteLength, 24);
});

test("rejects a truncated GGUF fixed header", async () => {
  const directory = await mkdtemp(join(tmpdir(), "alri-gguf-"));
  const filePath = join(directory, "truncated.gguf");
  const header = Buffer.alloc(8);
  header.write("GGUF", 0, "ascii");
  header.writeUInt32LE(3, 4);
  await writeFile(filePath, header);

  await assert.rejects(
    new GgufInspector().inspect(filePath),
    /fixed header is truncated/u,
  );
});

test("rejects GGUF counts that cannot fit in the file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "alri-gguf-"));
  const filePath = join(directory, "impossible-count.gguf");
  const header = Buffer.alloc(24);
  header.write("GGUF", 0, "ascii");
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(1n, 8);
  await writeFile(filePath, header);

  await assert.rejects(
    new GgufInspector().inspect(filePath),
    /counts cannot fit/u,
  );
});

test("rejects non-GGUF files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "alri-gguf-"));
  const filePath = join(directory, "model.gguf");
  await writeFile(filePath, "not a model");

  await assert.rejects(new GgufInspector().inspect(filePath), /not a GGUF/u);
});

test("rejects unsupported GGUF versions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "alri-gguf-"));
  const filePath = join(directory, "model.gguf");
  const header = Buffer.alloc(24);
  header.write("GGUF", 0, "ascii");
  header.writeUInt32LE(4, 4);
  await writeFile(filePath, header);

  await assert.rejects(
    new GgufInspector().inspect(filePath),
    /Unsupported GGUF version 4/u,
  );
});
