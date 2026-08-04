import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import * as publicApi from "../src/index.js";
import type {
  AlriRuntimeInstallRequest,
  AlriServerStartRequest,
  OpenAiCompatibleChatRequest,
  OpenAiCompatibleFetch,
} from "../src/index.js";

const nativeFetchTypeCheck: OpenAiCompatibleFetch = globalThis.fetch;
void nativeFetchTypeCheck;

const runtimeInstallRequestExample: AlriRuntimeInstallRequest = {
  runtime: "llama.cpp",
  source: true,
  version: "b10250",
  backend: "cpu",
  jobs: 4,
};

const serverStartRequestExample: AlriServerStartRequest = {
  runtime: "vllm",
  model: "owner/model",
  tensorParallelSize: 2,
  servedModelName: "public-model",
};

const chatRequestExample: OpenAiCompatibleChatRequest = {
  model: "public-model",
  messages: [
    { role: "developer", content: "Answer concisely." },
    { role: "user", content: "Hello" },
  ],
  maxCompletionTokens: 128,
  temperature: 0,
};

// @ts-expect-error RuntimeInstallRecord was an internal legacy type.
type LegacyRuntimeInstallRecordMustRemainPrivate = import("../src/index.js").RuntimeInstallRecord;
const legacyTypeSentinel:
  | LegacyRuntimeInstallRecordMustRemainPrivate
  | undefined = undefined;
void legacyTypeSentinel;

// @ts-expect-error CLI application internals are not part of the package API.
type CliApplicationMustRemainPrivate = import("../src/index.js").CliApplication;
const cliTypeSentinel: CliApplicationMustRemainPrivate | undefined = undefined;
void cliTypeSentinel;

test("exports only the intended package runtime surface", () => {
  assert.deepEqual(Object.keys(publicApi).sort(), [
    "AlriError",
    "createAlri",
    "createOpenAiCompatibleClient",
    "packageVersion",
    "toAlriError",
  ]);

  for (const internalName of [
    "RuntimeInstallRecord",
    "CliApplication",
    "createCliApplication",
    "parseArguments",
    "resolveAppPaths",
    "listRuntimeDescriptors",
  ]) {
    assert.equal(Object.hasOwn(publicApi, internalName), false, internalName);
  }

  assert.equal(runtimeInstallRequestExample.runtime, "llama.cpp");
  assert.equal(serverStartRequestExample.runtime, "vllm");
  assert.equal(chatRequestExample.messages[0]?.role, "developer");
});

test("keeps packageVersion aligned with package.json", async () => {
  const packageJsonUrl = new URL("../../package.json", import.meta.url);
  const packageManifest = JSON.parse(
    await readFile(packageJsonUrl, "utf8"),
  ) as { readonly version?: unknown };

  assert.equal(typeof packageManifest.version, "string");
  assert.equal(publicApi.packageVersion, packageManifest.version);
});
