import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";

import { ModelCliCommand } from "../src/application/modelCliCommand.js";
import { RuntimeToolCliCommand } from "../src/application/runtimeToolCliCommand.js";
import { ServeCliCommand } from "../src/application/serveCliCommand.js";
import { parseArguments } from "../src/cli/argumentParser.js";
import { CliOutput } from "../src/cli/output.js";
import { AlriError } from "../src/domain/errors.js";
import type { RuntimeInstallManifest } from "../src/domain/installation.js";
import type { ModelRecord, ResolvedModel } from "../src/domain/model.js";
import type { CommandSpec } from "../src/domain/process.js";
import type { LlamaCppForegroundServerRequest } from "../src/application/foregroundServer.js";

const digest = "a".repeat(64);
const modelRecord: ModelRecord = {
  schemaVersion: 1,
  name: "tiny",
  sourceKind: "local",
  source: "/models/tiny.gguf",
  localPath: "/models/tiny.gguf",
  managed: false,
  sha256: digest,
  byteLength: 1024,
  ggufVersion: 3,
  registeredAt: "2026-08-04T00:00:00.000Z",
};
const resolvedModel: ResolvedModel = {
  schemaVersion: 1,
  reference: "tiny",
  name: "tiny",
  sourceKind: "local",
  source: "/models/tiny.gguf",
  localPath: "/models/tiny.gguf",
  managed: false,
  sha256: digest,
  byteLength: 1024,
  ggufVersion: 3,
};

test("registers and lists models through the dedicated CLI command", async () => {
  const capture = createOutputCapture();
  let registerRequest: unknown;
  const command = new ModelCliCommand(capture.output, {
    list: async () => [modelRecord],
    register: async (request) => {
      registerRequest = request;
      return modelRecord;
    },
    resolve: async () => resolvedModel,
  });

  await command.run(
    parseArguments([
      "models",
      "add",
      "tiny",
      "./tiny.gguf",
      "--copy",
      "--sha256",
      digest,
    ]),
  );
  assert.equal(
    (registerRequest as { readonly name: string }).name,
    "tiny",
  );
  assert.equal(
    (registerRequest as { readonly copy: boolean }).copy,
    true,
  );
  assert.match(capture.stdout(), /Registered model tiny/u);

  await command.run(parseArguments(["models", "list"]));
  assert.match(capture.stdout(), /external/u);
});

test("resolves a model and translates typed serve options", async () => {
  const capture = createOutputCapture();
  let serverRequest: LlamaCppForegroundServerRequest | undefined;
  const installation = {
    directory: "/runtime",
    manifest: createManifest({ llama: "files/llama" }),
  };
  const command = new ServeCliCommand(
    capture.output,
    { resolve: async () => resolvedModel },
    { getSelected: async () => installation },
    {
      run: async (request) => {
        serverRequest = request;
        request.onReady?.({
          endpoint: "http://127.0.0.1:9090/health",
          attempts: 2,
          elapsedMilliseconds: 25,
          host: "127.0.0.1",
          port: 9090,
          alias: "tiny",
        });
        return { exitCode: 0, signal: null };
      },
    },
  );

  await command.run(
    parseArguments([
      "serve",
      "tiny",
      "--port",
      "9090",
      "--ctx-size",
      "4096",
      "--gpu-layers",
      "all",
      "--flash-attention",
      "on",
      "--no-warmup",
      "--device",
      "Metal",
      "--",
      "--verbose",
    ]),
  );

  assert.ok(serverRequest);
  assert.equal(serverRequest.modelPath, "/models/tiny.gguf");
  assert.equal(serverRequest.alias, "tiny");
  assert.equal(serverRequest.port, 9090);
  assert.equal(serverRequest.ctxSize, 4096);
  assert.equal(serverRequest.gpuLayers, "all");
  assert.equal(serverRequest.flashAttention, true);
  assert.equal(serverRequest.warmup, false);
  assert.equal(serverRequest.device, "Metal");
  assert.deepEqual(serverRequest.passthroughArguments, ["--verbose"]);
  assert.match(capture.stdout(), /http:\/\/127\.0\.0\.1:9090/u);
});

test("requires an installed llama.cpp runtime before serving", async () => {
  const capture = createOutputCapture();
  const command = new ServeCliCommand(
    capture.output,
    { resolve: async () => resolvedModel },
    { getSelected: async () => undefined },
    { run: async () => ({ exitCode: 0, signal: null }) },
  );

  await assert.rejects(
    command.run(parseArguments(["serve", "tiny"])),
    (error: unknown) =>
      error instanceof AlriError && error.code === "runtimeNotInstalled",
  );
});

test("lists and runs discovered llama.cpp tools with passthrough isolation", async () => {
  const capture = createOutputCapture();
  let spawnedCommand: CommandSpec | undefined;
  const installation = {
    directory: "/runtime",
    manifest: createManifest({
      llama: "files/bin/llama",
      quantize: "files/bin/llama-quantize",
    }),
  };
  const command = new RuntimeToolCliCommand(
    capture.output,
    { getSelected: async () => installation },
    {
      start: (commandSpec) => {
        spawnedCommand = commandSpec;
        return {
          exit: Promise.resolve({ exitCode: 0, signal: null }),
          terminate: () => true,
        };
      },
    },
  );

  await command.run(parseArguments(["run", "llama.cpp"]));
  assert.match(capture.stdout(), /quantize/u);

  await command.run(
    parseArguments([
      "run",
      "llama.cpp",
      "quantize",
      "--",
      "input.gguf",
      "output.gguf",
      "Q4_K_M",
    ]),
  );
  assert.ok(spawnedCommand);
  assert.equal(spawnedCommand.executablePath, "/runtime/files/bin/llama-quantize");
  assert.deepEqual(spawnedCommand.arguments, [
    "input.gguf",
    "output.gguf",
    "Q4_K_M",
  ]);
});

function createManifest(
  executables: Readonly<Record<string, string>>,
): RuntimeInstallManifest {
  return {
    schemaVersion: 1,
    installId: "llama.cpp@b10250/test",
    runtime: "llama.cpp",
    version: "b10250",
    backend: "metal",
    platform: process.platform,
    architecture: process.arch,
    executables,
    capabilities: Object.keys(executables),
    assets: [],
    installedAt: "2026-08-04T00:00:00.000Z",
    alriVersion: "0.1.0",
  };
}

function createOutputCapture(): {
  readonly output: CliOutput;
  readonly stdout: () => string;
  readonly stderr: () => string;
} {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      stdoutChunks.push(String(chunk));
      callback();
    },
  }) as NodeJS.WriteStream;
  const stderr = new Writable({
    write(chunk, _encoding, callback) {
      stderrChunks.push(String(chunk));
      callback();
    },
  }) as NodeJS.WriteStream;
  return {
    output: new CliOutput({ json: false, stdout, stderr }),
    stdout: () => stdoutChunks.join(""),
    stderr: () => stderrChunks.join(""),
  };
}
