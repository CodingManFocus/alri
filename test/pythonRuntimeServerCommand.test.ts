import assert from "node:assert/strict";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import { buildSglangServerCommand } from "../src/runtime/sglang/sglangServerCommand.js";
import { buildVllmServerCommand } from "../src/runtime/vllm/vllmServerCommand.js";

test("builds the official SGLang launch_server command with typed options", () => {
  const command = buildSglangServerCommand("/managed/sglang/venv", {
    model: "meta-llama/Llama-3.1-8B-Instruct",
    host: "127.0.0.1",
    port: 30_000,
    tensorParallelSize: 2,
    servedModelName: "llama",
    trustRemoteCode: true,
    dataType: "bfloat16",
    contextLength: 8192,
    memoryFractionStatic: 0.8,
    disableCudaGraph: true,
    extraArgs: ["--enable-metrics", "$(touch /tmp/not-executed)"],
    environment: { HF_HOME: "/managed/cache" },
  });

  assert.equal(command.executablePath, "/managed/sglang/venv/bin/python");
  assert.deepEqual(command.arguments, [
    "-m",
    "sglang.launch_server",
    "--model-path",
    "meta-llama/Llama-3.1-8B-Instruct",
    "--host",
    "127.0.0.1",
    "--port",
    "30000",
    "--tensor-parallel-size",
    "2",
    "--served-model-name",
    "llama",
    "--trust-remote-code",
    "--dtype",
    "bfloat16",
    "--context-length",
    "8192",
    "--mem-fraction-static",
    "0.8",
    "--cuda-graph-backend-decode",
    "disabled",
    "--cuda-graph-backend-prefill",
    "disabled",
    "--enable-metrics",
    "$(touch /tmp/not-executed)",
  ]);
  assert.equal(command.shell, false);
  assert.deepEqual(command.environment, { HF_HOME: "/managed/cache" });
});

test("builds the official vllm serve command with typed options", () => {
  const command = buildVllmServerCommand("/managed/vllm/venv", {
    model: "Qwen/Qwen3-8B",
    host: "0.0.0.0",
    allowNetwork: true,
    port: 8000,
    tensorParallelSize: 4,
    servedModelName: "qwen",
    dataType: "auto",
    maxModelLength: 32_768,
    gpuMemoryUtilization: 0.92,
    generationConfig: "vllm",
    extraArgs: ["--enable-prefix-caching"],
  });

  assert.equal(command.executablePath, "/managed/vllm/venv/bin/vllm");
  assert.deepEqual(command.arguments, [
    "serve",
    "Qwen/Qwen3-8B",
    "--host",
    "0.0.0.0",
    "--port",
    "8000",
    "--tensor-parallel-size",
    "4",
    "--served-model-name",
    "qwen",
    "--dtype",
    "auto",
    "--max-model-len",
    "32768",
    "--gpu-memory-utilization",
    "0.92",
    "--generation-config",
    "vllm",
    "--enable-prefix-caching",
  ]);
  assert.equal(command.shell, false);
});

test("rejects invalid common and runtime-specific server options", () => {
  assert.throws(
    () =>
      buildVllmServerCommand("/managed/vllm/venv", {
        model: "Qwen/Qwen3-8B",
        port: 70_000,
      }),
    (error: unknown) =>
      error instanceof AlriError && error.code === "invalidArguments",
  );
  assert.throws(
    () =>
      buildSglangServerCommand("/managed/sglang/venv", {
        model: "model",
        memoryFractionStatic: 0,
      }),
    (error: unknown) =>
      error instanceof AlriError && error.code === "invalidArguments",
  );
  assert.throws(
    () =>
      buildVllmServerCommand("/managed/vllm/venv", {
        model: "model",
        host: "0.0.0.0",
      }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("allowNetwork: true"),
  );
  assert.throws(
    () =>
      buildSglangServerCommand("/managed/sglang/venv", {
        model: "model",
        extraArgs: ["--port=9000"],
      }),
    (error: unknown) =>
      error instanceof AlriError && error.message.includes("managed option"),
  );
});

test("defaults to loopback and normalizes bracketed IPv6 for CLI arguments", () => {
  const defaultCommand = buildVllmServerCommand("/managed/vllm/venv", {
    model: "model",
  });
  assert.deepEqual(defaultCommand.arguments.slice(0, 5), [
    "serve",
    "model",
    "--host",
    "127.0.0.1",
  ]);

  const ipv6Command = buildSglangServerCommand("/managed/sglang/venv", {
    model: "model",
    host: "[::1]",
  });
  assert.deepEqual(ipv6Command.arguments.slice(4, 6), ["--host", "::1"]);
});

test("requires absolute server paths and conservative environment keys", () => {
  assert.throws(
    () =>
      buildVllmServerCommand("relative/venv", {
        model: "model",
      }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("server executable path must be a normalized absolute"),
  );
  assert.throws(
    () =>
      buildSglangServerCommand("/managed/sglang/venv", {
        model: "model",
        workingDirectory: "relative/cache",
      }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("workingDirectory must be a normalized absolute"),
  );
  assert.throws(
    () =>
      buildVllmServerCommand("/managed/vllm/venv", {
        model: "model",
        environment: { "HF-TOKEN": "secret" },
      }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("invalid environment entry"),
  );
  assert.throws(
    () =>
      buildVllmServerCommand("/managed/vllm/venv", {
        model: "model",
        environment: { ["__proto__"]: "unexpected" },
      }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("invalid environment entry"),
  );
});
