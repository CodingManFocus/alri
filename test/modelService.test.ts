import assert from "node:assert/strict";
import test from "node:test";

import { ModelService } from "../src/api/modelService.js";
import type { AlriModelRegisterRequest } from "../src/api/alri.js";
import { AlriError } from "../src/domain/errors.js";
import type { ModelRecord, ResolvedModel } from "../src/domain/model.js";

const digest = "a".repeat(64);
const resolvedModel: ResolvedModel = {
  schemaVersion: 1,
  reference: "tiny",
  name: "tiny",
  sourceKind: "local",
  source: "/models/tiny.gguf",
  localPath: "/models/tiny.gguf",
  managed: false,
  sha256: digest,
  byteLength: 1_024,
  ggufVersion: 3,
};
const modelRecord: ModelRecord = {
  schemaVersion: 1,
  name: "tiny",
  sourceKind: "local",
  source: "/models/tiny.gguf",
  localPath: "/models/tiny.gguf",
  managed: false,
  sha256: digest,
  byteLength: 1_024,
  ggufVersion: 3,
  registeredAt: "2026-08-04T00:00:00.000Z",
};

test("maps validated model requests to the model manager", async () => {
  const registerRequests: unknown[] = [];
  const resolveRequests: unknown[] = [];
  const service = new ModelService({
    register: async (request) => {
      registerRequests.push(request);
      return modelRecord;
    },
    resolve: async (reference, options) => {
      resolveRequests.push({ reference, options });
      return resolvedModel;
    },
    list: async () => [modelRecord],
  });
  const controller = new AbortController();
  const onProgress = (): void => undefined;

  assert.equal(
    await service.register({
      name: "tiny",
      reference: "./tiny.gguf",
      copy: true,
      force: false,
      expectedSha256: digest,
      signal: controller.signal,
      onProgress,
    }),
    modelRecord,
  );
  assert.equal(
    await service.resolve("tiny", {
      expectedSha256: digest,
      signal: controller.signal,
      onProgress,
    }),
    resolvedModel,
  );
  assert.deepEqual(await service.list(), [modelRecord]);
  assert.equal(registerRequests.length, 1);
  assert.equal(resolveRequests.length, 1);
});

test("rejects malformed model inputs before model I/O", async () => {
  let callCount = 0;
  const service = new ModelService({
    register: async () => {
      callCount += 1;
      return modelRecord;
    },
    resolve: async () => {
      callCount += 1;
      return resolvedModel;
    },
    list: async () => [],
  });

  await assert.rejects(
    service.register(null as unknown as AlriModelRegisterRequest),
    isInvalidArgument,
  );
  await assert.rejects(
    service.register({
      name: "tiny",
      reference: "./tiny.gguf",
      typoCopy: true,
    } as unknown as AlriModelRegisterRequest),
    isInvalidArgument,
  );
  await assert.rejects(
    service.resolve("tiny", { unexpected: true } as never),
    isInvalidArgument,
  );
  await assert.rejects(
    service.resolve(""),
    isInvalidArgument,
  );
  const inheritedForce = Object.assign(
    Object.create({ force: true }) as Record<string, unknown>,
    { name: "tiny", reference: "./tiny.gguf" },
  );
  await assert.rejects(
    service.register(
      inheritedForce as unknown as AlriModelRegisterRequest,
    ),
    isInvalidArgument,
  );
  assert.equal(callCount, 0);
});

function isInvalidArgument(error: unknown): boolean {
  return error instanceof AlriError && error.code === "invalidArguments";
}
