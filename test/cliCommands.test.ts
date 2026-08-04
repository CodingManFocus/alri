import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";

import { ModelCliCommand } from "../src/application/modelCliCommand.js";
import { CliApplication } from "../src/application/cliApplication.js";
import { RuntimeToolCliCommand } from "../src/application/runtimeToolCliCommand.js";
import { ServeCliCommand } from "../src/application/serveCliCommand.js";
import { parseArguments } from "../src/cli/argumentParser.js";
import { CliOutput } from "../src/cli/output.js";
import { AlriError } from "../src/domain/errors.js";
import type { RuntimeInstallManifest } from "../src/domain/installation.js";
import type { ModelRecord, ResolvedModel } from "../src/domain/model.js";
import type { CommandSpec } from "../src/domain/process.js";
import type { LlamaCppForegroundServerRequest } from "../src/application/foregroundServer.js";
import type { LlamaCppInstallRequest } from "../src/runtime/llamaCpp/llamaCppInstaller.js";
import type { LlamaCppSourceInstallRequest } from "../src/runtime/llamaCpp/llamaCppSourceInstaller.js";
import type { ManagedPythonRuntimeInstallRequest } from "../src/application/pythonRuntimeManager.js";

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

test("documents the managed llama.cpp serve compatibility floor", async () => {
  const capture = createOutputCapture();
  const command = new ServeCliCommand(
    capture.output,
    { resolve: async () => resolvedModel },
    { getSelected: async () => undefined },
    { run: async () => ({ exitCode: 0, signal: null }) },
  );

  await command.run(parseArguments(["serve", "--help"]));

  assert.match(
    capture.stdout(),
    /Managed llama\.cpp serving requires an official b10250 or newer runtime\./u,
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

test("preserves Ctrl-C as exit 130 for a raw llama.cpp tool", async () => {
  const capture = createOutputCapture();
  const installation = {
    directory: "/runtime",
    manifest: createManifest({ quantize: "files/bin/llama-quantize" }),
  };
  const command = new RuntimeToolCliCommand(
    capture.output,
    { getSelected: async () => installation },
    {
      start: () => ({
        exit: Promise.resolve({
          exitCode: 0,
          signal: null,
          forwardedSignal: "SIGINT",
        }),
        terminate: () => true,
      }),
    },
  );

  await assert.rejects(
    command.run(
      parseArguments([
        "run",
        "llama.cpp",
        "quantize",
        "--",
        "input.gguf",
        "output.gguf",
        "Q4_K_M",
      ]),
    ),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "cancelled" &&
      error.exitCode === 130,
  );
});

test("resolves the default llama.cpp backend before prebuilt installation", async () => {
  const capture = createOutputCapture();
  let installRequest: LlamaCppInstallRequest | undefined;
  const selectionRequests: Array<{ readonly mode: "prebuilt" | "source" }> = [];
  const installation = {
    directory: "/runtime/prebuilt",
    manifest: {
      ...createManifest({ llama: "files/llama" }),
      backend: "vulkan" as const,
    },
  };
  const application = new CliApplication(capture.output, {
    llamaCppAutoBackendSelector: {
      select: async (request) => {
        selectionRequests.push(request);
        return {
          mode: request.mode,
          platform: "linux",
          architecture: "x64",
          backend: "vulkan",
          reason: "vulkanDetected",
          explanation: "Selected Vulkan from the CLI regression test.",
          probes: [],
        };
      },
    },
    llamaCppInstaller: {
      install: async (request) => {
        installRequest = request;
        return installation;
      },
    },
  });

  await application.run(parseArguments(["install", "llama.cpp"]));

  assert.deepEqual(selectionRequests, [{ mode: "prebuilt" }]);
  assert.ok(installRequest);
  assert.equal(installRequest.version, "latest");
  assert.equal(installRequest.backend, "vulkan");
  assert.ok(installRequest.signal instanceof AbortSignal);
  assert.match(
    capture.stderr(),
    /Selected Vulkan from the CLI regression test\./u,
  );
});

test("routes exact source build options without reinterpreting definitions", async () => {
  const capture = createOutputCapture();
  let sourceRequest: LlamaCppSourceInstallRequest | undefined;
  const installation = {
    directory: "/runtime/source",
    manifest: createManifest({ llama: "files/llama" }),
  };
  const application = new CliApplication(capture.output, {
    llamaCppSourceInstaller: {
      install: async (request) => {
        sourceRequest = request;
        return installation;
      },
    },
  });

  await application.run(
    parseArguments([
      "install",
      "llama.cpp",
      "--source",
      "--version",
      "b10250",
      "--backend",
      "cpu",
      "--jobs",
      "3",
      "--native",
      "--cmake-definition",
      "GGML_SCHED_MAX_COPIES=8",
    ]),
  );

  assert.ok(sourceRequest);
  assert.equal(sourceRequest.tag, "b10250");
  assert.equal(sourceRequest.jobs, 3);
  assert.equal(sourceRequest.nativeOptimization, true);
  assert.equal(sourceRequest.cmakeDefinitions?.GGML_SCHED_MAX_COPIES, 8);
  assert.match(capture.stdout(), /source/u);
});

test("requires an exact source tag and rejects source-only options otherwise", async () => {
  const capture = createOutputCapture();
  const application = new CliApplication(capture.output, {
    llamaCppSourceInstaller: {
      install: async () => {
        throw new Error("must not install");
      },
    },
  });

  await assert.rejects(
    application.run(
      parseArguments(["install", "llama.cpp", "--source"]),
    ),
    /requires an exact --version/u,
  );
  await assert.rejects(
    application.run(
      parseArguments(["install", "llama.cpp", "--jobs", "3"]),
    ),
    /requires --source/u,
  );
});

test("routes an isolated vLLM installation with only Python runtime options", async () => {
  const capture = createOutputCapture();
  let managerRequest: ManagedPythonRuntimeInstallRequest | undefined;
  const installation = {
    directory: "/managed/runtimes/vllm/0.26.0/linux-x64-cuda-cu129",
    manifest: createPythonManifest("vllm", "0.26.0", "cu129"),
    reused: false,
  };
  const application = new CliApplication(capture.output, {
    pythonRuntimeManager: {
      install: async (request) => {
        managerRequest = request;
        return installation;
      },
    },
  });

  await application.run(
    parseArguments([
      "install",
      "vllm",
      "--version",
      "0.26.0",
      "--backend",
      "cuda",
      "--python",
      "/usr/bin/python3",
      "--reinstall",
    ]),
  );

  assert.ok(managerRequest);
  assert.equal(managerRequest.runtime, "vllm");
  assert.equal(managerRequest.packageVersion, "0.26.0");
  assert.equal(managerRequest.pythonExecutablePath, "/usr/bin/python3");
  assert.equal(managerRequest.reinstall, true);
  assert.ok(managerRequest.signal instanceof AbortSignal);
  assert.match(capture.stdout(), /Installed vLLM 0\.26\.0 \(cuda, cu129\)/u);
});

test("rejects llama.cpp-only and unsafe Python installation options", async () => {
  const capture = createOutputCapture();
  let installCalls = 0;
  const application = new CliApplication(capture.output, {
    pythonRuntimeManager: {
      install: async () => {
        installCalls += 1;
        return {
          directory: "/managed/sglang",
          manifest: createPythonManifest("sglang", "0.5.16", "cu130"),
          reused: false,
        };
      },
    },
  });

  await assert.rejects(
    application.run(
      parseArguments(["install", "sglang", "--source", "--version", "0.5.16"]),
    ),
    /only valid for llama\.cpp/u,
  );
  await assert.rejects(
    application.run(
      parseArguments(["install", "vllm", "--backend", "cpu"]),
    ),
    /supports only the CUDA backend/u,
  );
  await assert.rejects(
    application.run(
      parseArguments(["install", "vllm", "--python", "python3"]),
    ),
    /normalized absolute path/u,
  );
  await assert.rejects(
    application.run(
      parseArguments(["install", "llama.cpp", "--python", "/usr/bin/python3"]),
    ),
    /only valid for SGLang or vLLM/u,
  );
  assert.equal(installCalls, 0);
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

function createPythonManifest(
  runtime: "sglang" | "vllm",
  version: string,
  variant: string,
): RuntimeInstallManifest {
  return {
    schemaVersion: 1,
    installId: `${runtime}@${version}/test`,
    runtime,
    version,
    backend: "cuda",
    variant,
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
