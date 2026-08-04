import assert from "node:assert/strict";
import test from "node:test";

import {
  createTargetKey,
  parseRuntimeInstallManifest,
} from "../src/domain/installation.js";

const validManifest = {
  schemaVersion: 1,
  installId: "llama.cpp@b10000/darwin-arm64-metal",
  runtime: "llama.cpp",
  version: "b10000",
  backend: "metal",
  platform: "darwin",
  architecture: "arm64",
  executables: { server: "files/llama-server" },
  capabilities: ["server"],
  assets: [
    {
      name: "llama-b10000-bin-macos-arm64.tar.gz",
      sourceUrl: "https://example.com/llama.tar.gz",
      byteLength: 42,
      sha256: "a".repeat(64),
      integrityTrust: "upstreamVerified",
    },
  ],
  installedAt: "2026-08-04T00:00:00.000Z",
  alriVersion: "0.1.0",
};

test("parses a valid runtime installation manifest", () => {
  const manifest = parseRuntimeInstallManifest(validManifest);

  assert.equal(manifest.version, "b10000");
  assert.equal(manifest.executables.server, "files/llama-server");
});

test("rejects executable paths that leave the installation", () => {
  assert.throws(
    () =>
      parseRuntimeInstallManifest({
        ...validManifest,
        executables: { server: "../llama-server" },
      }),
    /invalid executables map/u,
  );
});
test("creates deterministic target keys", () => {
  assert.equal(
    createTargetKey({
      runtime: "llama.cpp",
      version: "b10000",
      backend: "metal",
      platform: "darwin",
      architecture: "arm64",
    }),
    "darwin-arm64-metal",
  );
});

test("includes accelerator variants in target keys", () => {
  assert.equal(
    createTargetKey({
      runtime: "llama.cpp",
      version: "b10000",
      backend: "cuda",
      variant: "12.4",
      platform: "win32",
      architecture: "x64",
    }),
    "win32-x64-cuda-12.4",
  );
});
