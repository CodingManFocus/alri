import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import type { RuntimeInstallManifest } from "../src/domain/installation.js";
import type { RuntimeName } from "../src/domain/runtime.js";
import { resolveAppPaths } from "../src/infrastructure/appPaths.js";
import { RuntimeInstallationStore } from "../src/infrastructure/runtimeInstallationStore.js";

test("lists and selects managed installations", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-store-"));
  const paths = resolveAppPaths({
    environment: { ALRI_HOME: rootDirectory },
  });
  const store = new RuntimeInstallationStore(paths);
  const target = {
    runtime: "llama.cpp" as const,
    version: "b10000",
    backend: "cpu" as const,
    platform: "linux" as const,
    architecture: "x64" as const,
  };
  const installDirectory = store.getInstallationDirectory(target);
  const manifest: RuntimeInstallManifest = {
    schemaVersion: 1,
    installId: "llama.cpp@b10000/linux-x64-cpu",
    ...target,
    executables: { server: "files/llama-server" },
    capabilities: ["server"],
    assets: [
      {
        name: "llama.tar.gz",
        sourceUrl: "https://example.com/llama.tar.gz",
        byteLength: 10,
        sha256: "b".repeat(64),
        integrityTrust: "recordedOnly",
      },
    ],
    installedAt: "2026-08-04T00:00:00.000Z",
    alriVersion: "0.1.0",
  };
  await mkdir(installDirectory, { recursive: true });
  await writeFile(
    join(installDirectory, "manifest.json"),
    JSON.stringify(manifest),
  );

  const [installation] = await store.list("llama.cpp");
  assert.equal(installation?.manifest.installId, manifest.installId);
  assert.ok(installation);
  await store.select(installation);
  assert.equal((await store.getSelected("llama.cpp"))?.directory, installDirectory);
});

test("serializes selection read-modify-write with a dedicated lock", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-store-lock-"));
  const paths = resolveAppPaths({
    environment: { ALRI_HOME: rootDirectory },
  });
  const lockPaths: string[] = [];
  let releaseCalls = 0;
  const store = new RuntimeInstallationStore(paths, {
    acquireSelectionLock: async (lockPath) => {
      lockPaths.push(lockPath);
      return {
        async release(): Promise<void> {
          releaseCalls += 1;
        },
      };
    },
  });
  const llamaInstallation = await materializeInstallation(store, {
    runtime: "llama.cpp",
    version: "b10000",
    backend: "cpu",
    platform: "linux",
    architecture: "x64",
  });
  const vllmInstallation = await materializeInstallation(store, {
    runtime: "vllm",
    version: "0.26.0",
    backend: "cuda",
    variant: "cu129",
    platform: "linux",
    architecture: "x64",
  });

  await store.select(llamaInstallation);
  await store.select(vllmInstallation);

  assert.deepEqual(lockPaths, [
    join(paths.stateDirectory, "runtimeSelections.lock"),
    join(paths.stateDirectory, "runtimeSelections.lock"),
  ]);
  assert.equal(releaseCalls, 2);
  assert.equal(
    (await store.getSelected("llama.cpp"))?.directory,
    llamaInstallation.directory,
  );
  assert.equal(
    (await store.getSelected("vllm"))?.directory,
    vllmInstallation.directory,
  );
});

test("rejects invalid runtime names and cross-runtime selection state", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-store-state-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const store = new RuntimeInstallationStore(paths);
  const vllmInstallation = await materializeInstallation(store, {
    runtime: "vllm",
    version: "0.26.0",
    backend: "cuda",
    variant: "cu129",
    platform: "linux",
    architecture: "x64",
  });

  await assert.rejects(
    store.list("../models" as RuntimeName),
    /Unsupported runtime/u,
  );
  await mkdir(paths.stateDirectory, { recursive: true });
  await writeFile(
    join(paths.stateDirectory, "runtimeSelections.json"),
    JSON.stringify({
      schemaVersion: 1,
      selections: {
        "llama.cpp": relative(
          paths.runtimesDirectory,
          join(vllmInstallation.directory, "manifest.json"),
        ),
      },
    }),
  );
  await assert.rejects(
    store.getSelected("llama.cpp"),
    isInvalidState,
  );
});

test("rejects malformed runtime selection documents", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-store-schema-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const store = new RuntimeInstallationStore(paths);
  const invalidStates: readonly unknown[] = [
    null,
    { schemaVersion: 2, selections: {} },
    { schemaVersion: 1, selections: null },
    { schemaVersion: 1, selections: {}, unexpected: true },
    { schemaVersion: 1, selections: { unknown: "value" } },
    { schemaVersion: 1, selections: { "llama.cpp": 42 } },
  ];

  await mkdir(paths.stateDirectory, { recursive: true });
  for (const state of invalidStates) {
    await writeFile(
      join(paths.stateDirectory, "runtimeSelections.json"),
      JSON.stringify(state),
    );
    await assert.rejects(store.getSelected("llama.cpp"), isInvalidState);
  }
});

test("rejects traversal and ambiguous runtime selection paths", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-store-path-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const store = new RuntimeInstallationStore(paths);
  const invalidPaths = [
    "../outside/manifest.json",
    "llama.cpp/../../../outside/manifest.json",
    "llama.cpp\\..\\outside\\manifest.json",
    ".",
    "",
    "/llama.cpp/b10000/linux-x64-cpu/manifest.json",
  ];

  await mkdir(paths.stateDirectory, { recursive: true });
  for (const manifestPath of invalidPaths) {
    await writeFile(
      join(paths.stateDirectory, "runtimeSelections.json"),
      JSON.stringify({
        schemaVersion: 1,
        selections: { "llama.cpp": manifestPath },
      }),
    );
    await assert.rejects(store.getSelected("llama.cpp"), isInvalidState);
  }
});

test("rejects manifests outside their canonical runtime target directory", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-store-layout-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const store = new RuntimeInstallationStore(paths);
  const target = {
    runtime: "llama.cpp" as const,
    version: "b10000",
    backend: "cpu" as const,
    platform: "linux" as const,
    architecture: "x64" as const,
  };
  const manifest: RuntimeInstallManifest = {
    schemaVersion: 1,
    installId: "llama.cpp@b10000/misplaced",
    ...target,
    executables: { server: "files/llama-server" },
    capabilities: ["server"],
    assets: [],
    installedAt: "2026-08-04T00:00:00.000Z",
    alriVersion: "0.1.0",
  };
  const misplacedDirectory = join(
    paths.runtimesDirectory,
    "llama.cpp",
    "b10000",
    "wrong-target",
  );
  await mkdir(misplacedDirectory, { recursive: true });
  await writeFile(
    join(misplacedDirectory, "manifest.json"),
    JSON.stringify(manifest),
  );

  await assert.rejects(store.list("llama.cpp"), isInvalidState);
  await assert.rejects(
    store.select({ directory: misplacedDirectory, manifest }),
    isInvalidState,
  );
  await mkdir(paths.stateDirectory, { recursive: true });
  await writeFile(
    join(paths.stateDirectory, "runtimeSelections.json"),
    JSON.stringify({
      schemaVersion: 1,
      selections: {
        "llama.cpp": "llama.cpp/b10000/wrong-target/manifest.json",
      },
    }),
  );
  await assert.rejects(store.getSelected("llama.cpp"), isInvalidState);
});

async function materializeInstallation(
  store: RuntimeInstallationStore,
  target: {
    readonly runtime: "llama.cpp" | "sglang" | "vllm";
    readonly version: string;
    readonly backend: "cpu" | "cuda";
    readonly variant?: string;
    readonly platform: "linux";
    readonly architecture: "x64";
  },
) {
  const directory = store.getInstallationDirectory(target);
  const manifest: RuntimeInstallManifest = {
    schemaVersion: 1,
    installId: `${target.runtime}@${target.version}/test`,
    ...target,
    executables: { server: "bin/server" },
    capabilities: ["server"],
    assets: [],
    installedAt: "2026-08-04T00:00:00.000Z",
    alriVersion: "0.1.0",
  };
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
  return { directory, manifest };
}

function isInvalidState(error: unknown): boolean {
  return error instanceof AlriError && error.code === "stateInvalid";
}
