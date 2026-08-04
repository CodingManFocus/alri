import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { RuntimeInstallManifest } from "../src/domain/installation.js";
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
