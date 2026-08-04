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
