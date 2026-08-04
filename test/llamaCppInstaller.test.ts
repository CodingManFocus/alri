import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolveAppPaths } from "../src/infrastructure/appPaths.js";
import { RuntimeInstallationStore } from "../src/infrastructure/runtimeInstallationStore.js";
import { LlamaCppInstaller } from "../src/runtime/llamaCpp/llamaCppInstaller.js";
import type { LlamaCppRelease } from "../src/runtime/llamaCpp/llamaCppTypes.js";
import type { InstalledRuntime } from "../src/infrastructure/runtimeInstallationStore.js";

const release: LlamaCppRelease = {
  tag: "b10000",
  url: "https://github.com/ggml-org/llama.cpp/releases/tag/b10000",
  publishedAt: "2026-08-04T00:00:00.000Z",
  isDraft: false,
  isPrerelease: false,
  assets: [
    {
      name: "llama-b10000-bin-macos-arm64.tar.gz",
      url: "https://example.com/llama.tar.gz",
      size: 7,
      digest: null,
    },
  ],
};

test("installs, verifies, records, and selects llama.cpp atomically", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-installer-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const store = new RuntimeInstallationStore(paths);
  let downloadCount = 0;
  const installer = new LlamaCppInstaller({
    paths,
    installationStore: store,
    platform: "darwin",
    architecture: "arm64",
    createId: () => "operation",
    now: () => new Date("2026-08-04T00:00:00.000Z"),
    releaseSource: { getRelease: async () => release },
    downloader: {
      downloadFile: async (_input, filePath) => {
        downloadCount += 1;
        await writeFile(filePath, "archive");
        return {
          filePath,
          finalUrl: "https://cdn.example.com/llama.tar.gz",
          size: 7,
          sha256: "c".repeat(64),
        };
      },
    },
    extractArchive: async (_archivePath, destinationDirectory) => {
      await mkdir(join(destinationDirectory, "build", "bin"), {
        recursive: true,
      });
      await writeFile(
        join(destinationDirectory, "build", "bin", "llama-server"),
        "binary",
      );
    },
    commandExecutor: {
      run: async () => ({
        exitCode: 0,
        signal: null,
        stdout: "version b10000",
        stderr: "",
      }),
    },
  });

  const installed = await installer.install();

  assert.equal(installed.manifest.version, "b10000");
  assert.equal(installed.manifest.backend, "metal");
  assert.equal(
    installed.manifest.executables.server,
    "files/build/bin/llama-server",
  );
  assert.equal(installed.manifest.assets[0]?.integrityTrust, "recordedOnly");
  assert.equal((await store.getSelected("llama.cpp"))?.directory, installed.directory);

  const repeated = await installer.install();
  assert.equal(repeated.directory, installed.directory);
  assert.equal(downloadCount, 1);
});

test("restores the previous prebuilt install when selection fails", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-installer-rollback-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const selectionFailure = new Error("selection failed deliberately");
  class FailingSelectionStore extends RuntimeInstallationStore {
    public override async select(_installation: InstalledRuntime): Promise<void> {
      throw selectionFailure;
    }
  }
  const store = new FailingSelectionStore(paths);
  const target = {
    runtime: "llama.cpp" as const,
    version: "b10000",
    backend: "metal" as const,
    platform: "darwin" as const,
    architecture: "arm64" as const,
  };
  const installDirectory = store.getInstallationDirectory(target);
  const oldMarker = join(installDirectory, "old-installation.txt");
  await mkdir(installDirectory, { recursive: true });
  await writeFile(oldMarker, "keep me");
  await writeFile(
    join(installDirectory, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      installId: "llama.cpp@b10000/old",
      ...target,
      executables: { server: "old/llama-server" },
      capabilities: ["server"],
      assets: [],
      installedAt: "2026-08-03T00:00:00.000Z",
      alriVersion: "0.1.0",
    }),
  );
  const installer = new LlamaCppInstaller({
    paths,
    installationStore: store,
    platform: "darwin",
    architecture: "arm64",
    createId: () => "rollback-operation",
    releaseSource: { getRelease: async () => release },
    downloader: {
      downloadFile: async (_input, filePath) => {
        await writeFile(filePath, "archive");
        return {
          filePath,
          finalUrl: "https://cdn.example.com/llama.tar.gz",
          size: 7,
          sha256: "c".repeat(64),
        };
      },
    },
    extractArchive: async (_archivePath, destinationDirectory) => {
      await mkdir(join(destinationDirectory, "build", "bin"), {
        recursive: true,
      });
      await writeFile(
        join(destinationDirectory, "build", "bin", "llama-server"),
        "new binary",
      );
    },
    commandExecutor: {
      run: async () => ({
        exitCode: 0,
        signal: null,
        stdout: "version b10000",
        stderr: "",
      }),
    },
  });

  await assert.rejects(
    installer.install({ reinstall: true }),
    (error: unknown) => error === selectionFailure,
  );
  assert.equal(await readFile(oldMarker, "utf8"), "keep me");
  assert.equal(
    (await store.readInstallation(installDirectory))?.manifest.installId,
    "llama.cpp@b10000/old",
  );
});
