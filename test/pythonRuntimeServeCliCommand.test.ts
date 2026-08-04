import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";

import type { PythonRuntimeForegroundServerRequest } from "../src/application/pythonRuntimeForegroundServer.js";
import { PythonRuntimeServeCliCommand } from "../src/application/pythonRuntimeServeCliCommand.js";
import { ServeCliCommand } from "../src/application/serveCliCommand.js";
import { parseArguments } from "../src/cli/argumentParser.js";
import { CliOutput } from "../src/cli/output.js";
import { AlriError } from "../src/domain/errors.js";
import type { RuntimeInstallManifest } from "../src/domain/installation.js";

test("dispatches SGLang without resolving the Python model as GGUF", async () => {
  const capture = createOutputCapture(false);
  let modelResolutionCount = 0;
  let request: PythonRuntimeForegroundServerRequest | undefined;
  const pythonCommand = new PythonRuntimeServeCliCommand(
    capture.output,
    { getSelected: async () => createInstallation("sglang") },
    {
      run: async (value) => {
        request = value;
        value.onReady?.({
          endpoint: "http://127.0.0.1:30000/health",
          attempts: 2,
          elapsedMilliseconds: 50,
          runtime: "sglang",
          model: value.model,
          host: "127.0.0.1",
          port: 30_000,
        });
        return { exitCode: 0, signal: null };
      },
    },
  );
  const command = new ServeCliCommand(
    capture.output,
    {
      resolve: async () => {
        modelResolutionCount += 1;
        throw new Error("must not resolve a Python model");
      },
    },
    { getSelected: async () => undefined },
    { run: async () => ({ exitCode: 0, signal: null }) },
    pythonCommand,
  );

  await command.run(
    parseArguments([
      "serve",
      "meta-llama/Llama-3.1-8B-Instruct",
      "--runtime",
      "sglang",
      "--tensor-parallel-size",
      "2",
      "--context-length",
      "8192",
      "--memory-fraction-static",
      "0.75",
      "--disable-cuda-graph",
      "--trust-remote-code",
    ]),
  );

  assert.equal(modelResolutionCount, 0);
  assert.ok(request?.runtime === "sglang");
  assert.equal(request.model, "meta-llama/Llama-3.1-8B-Instruct");
  assert.equal(request.tensorParallelSize, 2);
  assert.equal(request.contextLength, 8_192);
  assert.equal(request.memoryFractionStatic, 0.75);
  assert.equal(request.disableCudaGraph, true);
  assert.equal(request.trustRemoteCode, true);
  assert.ok(request.signal instanceof AbortSignal);
  assert.match(capture.stdout(), /SGLang is ready/u);
});

test("maps vLLM options and emits a stable JSON readiness event", async () => {
  const capture = createOutputCapture(true);
  let request: PythonRuntimeForegroundServerRequest | undefined;
  const command = new PythonRuntimeServeCliCommand(
    capture.output,
    { getSelected: async () => createInstallation("vllm") },
    {
      run: async (value) => {
        request = value;
        value.onReady?.({
          endpoint: "http://127.0.0.1:8000/health",
          attempts: 1,
          elapsedMilliseconds: 10,
          runtime: "vllm",
          model: value.model,
          host: "127.0.0.1",
          port: 8_000,
        });
        return { exitCode: 0, signal: null };
      },
    },
  );

  await command.run(
    parseArguments([
      "serve",
      "/models/qwen",
      "--runtime",
      "vllm",
      "--max-model-length",
      "32768",
      "--gpu-memory-utilization",
      "0.9",
      "--generation-config",
      "vllm",
      "--served-model-name",
      "qwen-local",
      "--dtype",
      "bfloat16",
    ]),
    "vllm",
  );

  assert.ok(request?.runtime === "vllm");
  assert.equal(request.maxModelLength, 32_768);
  assert.equal(request.gpuMemoryUtilization, 0.9);
  assert.equal(request.generationConfig, "vllm");
  assert.equal(request.servedModelName, "qwen-local");
  assert.equal(request.dataType, "bfloat16");
  assert.deepEqual(JSON.parse(capture.stdout()), {
    event: "ready",
    runtime: "vllm",
    version: "0.26.0",
    model: "/models/qwen",
    servedModelName: "qwen-local",
    baseUrl: "http://127.0.0.1:8000",
    healthEndpoint: "http://127.0.0.1:8000/health",
    startupMilliseconds: 10,
  });
});

test("rejects cross-runtime options, unsafe fractions, and Python passthrough", async () => {
  const capture = createOutputCapture(false);
  const command = new PythonRuntimeServeCliCommand(
    capture.output,
    {
      getSelected: async (runtime) =>
        createInstallation(runtime as "sglang" | "vllm"),
    },
    { run: async () => ({ exitCode: 0, signal: null }) },
  );

  await assert.rejects(
    command.run(
      parseArguments([
        "serve",
        "model",
        "--runtime",
        "sglang",
        "--max-model-length",
        "8",
      ]),
      "sglang",
    ),
    /Unknown option: --max-model-length/u,
  );
  await assert.rejects(
    command.run(
      parseArguments([
        "serve",
        "model",
        "--runtime",
        "vllm",
        "--gpu-memory-utilization",
        "1.1",
      ]),
      "vllm",
    ),
    /greater than 0 and at most 1/u,
  );
  await assert.rejects(
    command.run(
      parseArguments([
        "serve",
        "model",
        "--runtime",
        "sglang",
        "--memory-fraction-static",
        "0x1",
      ]),
      "sglang",
    ),
    /greater than 0 and at most 1/u,
  );
  await assert.rejects(
    command.run(
      parseArguments([
        "serve",
        "model",
        "--runtime",
        "vllm",
        "--",
        "--host",
        "0.0.0.0",
      ]),
      "vllm",
    ),
    /does not accept passthrough/u,
  );
});

test("reports a missing selected Python runtime with an install hint", async () => {
  const capture = createOutputCapture(false);
  const command = new PythonRuntimeServeCliCommand(
    capture.output,
    { getSelected: async () => undefined },
    { run: async () => ({ exitCode: 0, signal: null }) },
  );

  await assert.rejects(
    command.run(
      parseArguments(["serve", "model", "--runtime", "vllm"]),
      "vllm",
    ),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "runtimeNotInstalled" &&
      error.hint === "Run alri install vllm first.",
  );
});

test("rejects an unsupported serve runtime before llama.cpp model resolution", async () => {
  const capture = createOutputCapture(false);
  let resolutions = 0;
  const command = new ServeCliCommand(
    capture.output,
    {
      resolve: async () => {
        resolutions += 1;
        throw new Error("must not resolve");
      },
    },
    { getSelected: async () => undefined },
    { run: async () => ({ exitCode: 0, signal: null }) },
  );

  await assert.rejects(
    command.run(parseArguments(["serve", "model", "--runtime", "other"])),
    (error: unknown) =>
      error instanceof AlriError && error.code === "unsupportedRuntime",
  );
  assert.equal(resolutions, 0);
});

function createInstallation(runtime: "sglang" | "vllm") {
  const version = runtime === "sglang" ? "0.5.16" : "0.26.0";
  return {
    directory: `/managed/${runtime}`,
    manifest: createManifest(runtime, version),
  };
}

function createManifest(
  runtime: "sglang" | "vllm",
  version: string,
): RuntimeInstallManifest {
  return {
    schemaVersion: 1,
    installId: `${runtime}@${version}/test`,
    runtime,
    version,
    backend: "cuda",
    variant: runtime === "sglang" ? "cu130" : "cu129",
    platform: "linux",
    architecture: "x64",
    executables: {
      python: "venv/bin/python",
      server: runtime === "sglang" ? "venv/bin/python" : "venv/bin/vllm",
    },
    capabilities: ["server", "openai-compatible-api"],
    assets: [],
    installedAt: "2026-08-04T00:00:00.000Z",
    alriVersion: "0.1.0",
  };
}

function createOutputCapture(json: boolean): {
  readonly output: CliOutput;
  readonly stdout: () => string;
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
    output: new CliOutput({ json, stdout, stderr }),
    stdout: () => stdoutChunks.join(""),
  };
}
