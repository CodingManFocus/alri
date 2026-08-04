import assert from "node:assert/strict";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import type { RuntimeInstallManifest } from "../src/domain/installation.js";
import {
  createLlamaCppToolCommand,
  listLlamaCppTools,
} from "../src/runtime/llamaCpp/llamaCppToolCommand.js";

const installationDirectory = "/opt/alri/runtimes/llama.cpp/b10250/cpu";

test("runs any discovered llama.cpp executable without a shell", () => {
  const manifest = createManifest({
    quantize: "files/bin/llama-quantize",
    llama: "files/bin/llama",
    bench: "files/bin/llama-bench",
  });
  const arguments_ = ["--help", "$(touch /tmp/not-executed)"];

  const command = createLlamaCppToolCommand({
    manifest,
    installationDirectory,
    tool: "quantize",
    arguments: arguments_,
  });

  assert.equal(
    command.executablePath,
    `${installationDirectory}/files/bin/llama-quantize`,
  );
  assert.deepEqual(command.arguments, arguments_);
  assert.equal(command.workingDirectory, installationDirectory);
  assert.deepEqual(listLlamaCppTools(manifest), ["bench", "llama", "quantize"]);
});

test("rejects missing tools, unsafe names, and untrusted manifest paths", () => {
  const manifest = createManifest({ server: "files/bin/llama-server" });

  assert.throws(
    () =>
      createLlamaCppToolCommand({
        manifest,
        installationDirectory,
        tool: "quantize",
      }),
    (error: unknown) =>
      error instanceof AlriError && error.hint === "Installed tools: server",
  );
  assert.throws(
    () =>
      createLlamaCppToolCommand({
        manifest,
        installationDirectory,
        tool: "../server",
      }),
    /Invalid llama.cpp tool name/u,
  );
  assert.throws(
    () =>
      createLlamaCppToolCommand({
        manifest: createManifest({ server: "../outside" }),
        installationDirectory,
        tool: "server",
      }),
    /outside its installation directory/u,
  );
});

function createManifest(
  executables: Readonly<Record<string, string>>,
): RuntimeInstallManifest {
  return {
    schemaVersion: 1,
    installId: "llama.cpp@b10250/test",
    runtime: "llama.cpp",
    version: "b10250",
    backend: "cpu",
    platform: process.platform,
    architecture: process.arch,
    executables,
    capabilities: Object.keys(executables),
    assets: [],
    installedAt: "2026-08-04T00:00:00.000Z",
    alriVersion: "0.1.0",
  };
}
