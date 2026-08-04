import assert from "node:assert/strict";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import type { RuntimeInstallManifest } from "../src/domain/installation.js";
import {
  createLlamaCppServerCommand,
  createLlamaCppServerLaunch,
} from "../src/runtime/llamaCpp/llamaCppServerCommand.js";

const installationDirectory = "/opt/alri/llama.cpp/b10250/cpu";
const modelPath = "/models/tiny-chat.gguf";

test("prefers the unified llama serve command with explicit safe defaults", () => {
  const command = createLlamaCppServerCommand({
    manifest: createManifest({
      llama: "files/bin/llama",
      server: "files/bin/llama-server",
    }),
    installationDirectory,
    modelPath,
  });

  assert.equal(command.executablePath, `${installationDirectory}/files/bin/llama`);
  assert.deepEqual(command.arguments, [
    "serve",
    "--model",
    modelPath,
    "--host",
    "127.0.0.1",
    "--port",
    "8080",
    "--alias",
    "tiny-chat",
    "--no-ui",
  ]);
  assert.equal(command.workingDirectory, installationDirectory);
});

test("falls back to llama-server when the unified executable is unavailable", () => {
  const command = createLlamaCppServerCommand({
    manifest: createManifest({ server: "files/llama-server" }),
    installationDirectory,
    modelPath,
  });

  assert.equal(command.executablePath, `${installationDirectory}/files/llama-server`);
  assert.equal(command.arguments[0], "--model");
  assert.ok(!command.arguments.includes("serve"));
});

test("fails closed for historical server dialects before executable selection", () => {
  const historicalManifest = {
    ...createManifest({}),
    installId: "llama.cpp@b3143/test",
    version: "b3143",
  } satisfies RuntimeInstallManifest;

  assert.throws(
    () =>
      createLlamaCppServerCommand({
        manifest: historicalManifest,
        installationDirectory,
        modelPath,
      }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "unsupportedRuntime" &&
      /official b10250 or newer/u.test(error.message) &&
      /alri run llama\.cpp/u.test(error.hint ?? ""),
  );
});

test("keeps an explicit macOS CPU installation off Metal by default", () => {
  const command = createLlamaCppServerCommand({
    manifest: createManifest(
      { server: "files/llama-server" },
      { platform: "darwin", architecture: "arm64", backend: "cpu" },
    ),
    installationDirectory,
    modelPath,
  });

  assert.deepEqual(command.arguments.slice(-2), ["--n-gpu-layers", "0"]);
});

test("honors an explicit GPU layer setting for a macOS CPU installation", () => {
  const command = createLlamaCppServerCommand({
    manifest: createManifest(
      { server: "files/llama-server" },
      { platform: "darwin", architecture: "arm64", backend: "cpu" },
    ),
    installationDirectory,
    modelPath,
    gpuLayers: 4,
  });

  assert.deepEqual(command.arguments.slice(-2), ["--n-gpu-layers", "4"]);
});

test("translates typed stable options and preserves passthrough order", () => {
  const passthroughArguments = [
    "--override-kv",
    "tokenizer.ggml.add_bos_token=bool:false",
    "--verbose",
  ];
  const command = createLlamaCppServerCommand({
    manifest: createManifest({ llama: "files/llama" }),
    installationDirectory,
    modelPath,
    host: "::1",
    port: 9090,
    alias: "tiny",
    ctxSize: 8192,
    gpuLayers: "all",
    threads: 8,
    parallel: 4,
    batchSize: 1024,
    ubatchSize: 256,
    flashAttention: true,
    mmap: false,
    warmup: false,
    cachePrompt: true,
    apiKeyFile: "/run/secrets/llama-api-keys",
    offline: true,
    passthroughArguments,
  });

  assert.deepEqual(command.arguments.slice(10), [
    "--ctx-size",
    "8192",
    "--n-gpu-layers",
    "all",
    "--threads",
    "8",
    "--parallel",
    "4",
    "--batch-size",
    "1024",
    "--ubatch-size",
    "256",
    "--flash-attn",
    "on",
    "--no-mmap",
    "--no-warmup",
    "--cache-prompt",
    "--api-key-file",
    "/run/secrets/llama-api-keys",
    "--offline",
    ...passthroughArguments,
  ]);
  assert.deepEqual(
    command.arguments.slice(-passthroughArguments.length),
    passthroughArguments,
  );
});

test("requires explicit authorization for non-loopback binds", () => {
  const request = {
    manifest: createManifest({ server: "files/llama-server" }),
    installationDirectory,
    modelPath,
    host: "0.0.0.0",
  } as const;

  assert.throws(
    () => createLlamaCppServerLaunch(request),
    /requires allowNetwork/u,
  );
  assert.equal(
    createLlamaCppServerLaunch({ ...request, allowNetwork: true }).host,
    "0.0.0.0",
  );
});

test("normalizes bracketed IPv6 hosts for the llama.cpp CLI", () => {
  const launch = createLlamaCppServerLaunch({
    manifest: createManifest({ server: "files/llama-server" }),
    installationDirectory,
    modelPath,
    host: "[::1]",
  });

  assert.equal(launch.host, "::1");
  const hostIndex = launch.command.arguments.indexOf("--host");
  assert.equal(launch.command.arguments[hostIndex + 1], "::1");
});

test("rejects relative models and managed passthrough overrides", () => {
  const baseRequest = {
    manifest: createManifest({ server: "files/llama-server" }),
    installationDirectory,
    modelPath,
  } as const;

  assert.throws(
    () => createLlamaCppServerCommand({ ...baseRequest, modelPath: "tiny.gguf" }),
    /absolute path/u,
  );
  assert.throws(
    () =>
      createLlamaCppServerCommand({
        ...baseRequest,
        passthroughArguments: ["-mother.gguf"],
      }),
    /managed by ALRI/u,
  );
  assert.throws(
    () =>
      createLlamaCppServerCommand({
        ...baseRequest,
        alias: "unsafe\nheader",
      }),
    /control characters/u,
  );
  assert.throws(
    () =>
      createLlamaCppServerCommand({
        ...baseRequest,
        alias: "z,a",
      }),
    /cannot contain commas/u,
  );
});

function createManifest(
  executables: Readonly<Record<string, string>>,
  target: Pick<
    RuntimeInstallManifest,
    "platform" | "architecture" | "backend"
  > = {
    platform: "linux",
    architecture: "x64",
    backend: "cpu",
  },
): RuntimeInstallManifest {
  return {
    schemaVersion: 1,
    installId: "llama.cpp@b10250/test",
    runtime: "llama.cpp",
    version: "b10250",
    backend: target.backend,
    platform: target.platform,
    architecture: target.architecture,
    executables,
    capabilities: Object.keys(executables),
    assets: [],
    installedAt: "2026-08-04T00:00:00.000Z",
    alriVersion: "0.1.0",
  };
}
