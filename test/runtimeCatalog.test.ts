import assert from "node:assert/strict";
import test from "node:test";

import {
  getRuntimeDescriptor,
  listRuntimeDescriptors,
} from "../src/runtime/runtimeCatalog.js";

test("llama.cpp is the stable primary runtime", () => {
  const runtime = getRuntimeDescriptor("llama.cpp");

  assert.equal(runtime.supportLevel, "stable");
  assert.deepEqual(runtime.supportedPlatforms, ["darwin", "linux", "win32"]);
});

test("the runtime catalog includes all target runtimes", () => {
  assert.deepEqual(
    listRuntimeDescriptors().map((runtime) => runtime.name),
    ["llama.cpp", "sglang", "vllm"],
  );
});

