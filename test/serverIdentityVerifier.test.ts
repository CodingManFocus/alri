import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import {
  LlamaCppServerIdentityVerifier,
  PythonServerIdentityVerifier,
  type IdentityFetchOptions,
  type IdentityResponse,
} from "../src/infrastructure/http/serverIdentityVerifier.js";
import { SecureApiKeyFileReader } from "../src/infrastructure/security/apiKeyFileReader.js";

test("verifies llama.cpp model_path through authenticated manual GET /props", async () => {
  const requests: Array<{
    readonly endpoint: string;
    readonly options: IdentityFetchOptions;
  }> = [];
  const verifier = new LlamaCppServerIdentityVerifier({
    apiKeyFileReader: {
      readFirstKey: async () => "secret-key",
    },
    fetch: async (endpoint, options) => {
      requests.push({ endpoint, options });
      return endpoint.endsWith("/v1/models")
        ? jsonResponse(200, {
            object: "list",
            data: [
              { id: "tiny", object: "model", owned_by: "llamacpp" },
            ],
          })
        : jsonResponse(200, { model_path: "/models/tiny.gguf" });
    },
  });

  await verifier.verify({
    healthEndpoint: "http://127.0.0.1:8080/health",
    expectedModelPath: "/models/tiny.gguf",
    expectedAlias: "tiny",
    apiKeyFile: "/run/secrets/llama-keys",
  });

  assert.equal(requests[0]?.endpoint, "http://127.0.0.1:8080/v1/models");
  assert.equal(requests[0]?.options.headers.authorization, undefined);
  assert.equal(requests[1]?.endpoint, "http://127.0.0.1:8080/props");
  assert.equal(requests[1]?.options.method, "GET");
  assert.equal(requests[1]?.options.redirect, "manual");
  assert.equal(
    requests[1]?.options.headers.authorization,
    "Bearer secret-key",
  );
});

test("rejects a foreign llama.cpp model path", async () => {
  const verifier = new LlamaCppServerIdentityVerifier({
    fetch: async (endpoint) =>
      endpoint.endsWith("/v1/models")
        ? jsonResponse(200, {
            object: "list",
            data: [
              { id: "owned", object: "model", owned_by: "llamacpp" },
            ],
          })
        : jsonResponse(200, { model_path: "/models/foreign.gguf" }),
  });

  await assert.rejects(
    verifier.verify({
      healthEndpoint: "http://127.0.0.1:8080/health",
      expectedModelPath: "/models/owned.gguf",
      expectedAlias: "owned",
    }),
    (error: unknown) =>
      error instanceof AlriError && error.code === "serverStartFailed",
  );
});

test("accepts legacy llama.cpp props without model_path after alias verification", async () => {
  for (const propsStatus of [200, 404]) {
    const verifier = new LlamaCppServerIdentityVerifier({
      fetch: async (endpoint) =>
        endpoint.endsWith("/v1/models")
          ? jsonResponse(200, {
              object: "list",
              data: [
                { id: "legacy", object: "model", owned_by: "llamacpp" },
              ],
            })
          : jsonResponse(propsStatus, { total_slots: 1 }),
    });

    await verifier.verify({
      healthEndpoint: "http://127.0.0.1:8080/health",
      expectedModelPath: "/models/legacy.gguf",
      expectedAlias: "legacy",
    });
  }
});

test("does not treat arbitrary llama.cpp props errors as legacy", async () => {
  const verifier = new LlamaCppServerIdentityVerifier({
    fetch: async (endpoint) =>
      endpoint.endsWith("/v1/models")
        ? jsonResponse(200, {
            object: "list",
            data: [
              { id: "owned", object: "model", owned_by: "llamacpp" },
            ],
          })
        : jsonResponse(401, {}),
  });

  await assert.rejects(
    verifier.verify({
      healthEndpoint: "http://127.0.0.1:8080/health",
      expectedModelPath: "/models/owned.gguf",
      expectedAlias: "owned",
    }),
    /HTTP 401/u,
  );
});

test("reads the first upstream-compatible non-comment llama.cpp API key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "alri-api-key-"));
  try {
    const keyPath = join(directory, "keys.txt");
    await writeFile(keyPath, "# comment\n\nfirst key\nsecond-key\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    const reader = new SecureApiKeyFileReader();

    assert.equal(await reader.readFirstKey(keyPath), "first key");
    await writeFile(keyPath, "# comment only\n", "utf8");
    assert.equal(await reader.readFirstKey(keyPath), undefined);
    await writeFile(keyPath, "# comment\r\nkey\r\n", "utf8");
    await assert.rejects(reader.readFirstKey(keyPath), /control or non-ASCII/u);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("verifies vLLM and SGLang base model cards while allowing LoRA cards", async () => {
  const responses = [
    {
      object: "list",
      data: [
        {
          id: "adapter",
          object: "model",
          owned_by: "vllm",
          root: "base-id",
          parent: "served-id",
        },
        {
          id: "served-id",
          object: "model",
          owned_by: "vllm",
          root: "org/base-model",
          parent: null,
        },
      ],
    },
    {
      object: "list",
      data: [
        {
          id: "served-sglang",
          object: "model",
          owned_by: "sglang",
          root: "served-sglang",
          parent: null,
        },
      ],
    },
    { model_path: "org/ignored-for-sglang" },
  ];
  const verifier = new PythonServerIdentityVerifier({
    fetch: async () => jsonResponse(200, responses.shift()),
  });

  await verifier.verify({
    runtime: "vllm",
    healthEndpoint: "http://127.0.0.1:8000/health",
    expectedModelId: "served-id",
    expectedModel: "org/base-model",
  });
  await verifier.verify({
    runtime: "sglang",
    healthEndpoint: "http://127.0.0.1:30000/health",
    expectedModelId: "served-sglang",
    expectedModel: "org/ignored-for-sglang",
  });
});

test("fails closed on redirects and discards the response", async () => {
  let cancelled = false;
  const verifier = new PythonServerIdentityVerifier({
    fetch: async () => ({
      status: 302,
      body: {
        cancel: async () => {
          cancelled = true;
        },
      },
      json: async () => ({}),
    }),
  });

  await assert.rejects(
    verifier.verify({
      runtime: "vllm",
      healthEndpoint: "http://127.0.0.1:8000/health",
      expectedModelId: "model",
      expectedModel: "model",
    }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "serverStartFailed" &&
      /redirects are refused/u.test(error.hint ?? ""),
  );
  assert.equal(cancelled, true);
});

test("times out an identity fetch that ignores AbortSignal", async () => {
  const verifier = new PythonServerIdentityVerifier({
    fetch: async () => new Promise<IdentityResponse>(() => undefined),
  });

  await assert.rejects(
    verifier.verify({
      runtime: "vllm",
      healthEndpoint: "http://127.0.0.1:8000/health",
      expectedModelId: "model",
      expectedModel: "model",
      timeoutMilliseconds: 10,
    }),
    /Timed out/u,
  );
});

test("preserves the caller AbortSignal reason", async () => {
  const controller = new AbortController();
  const reason = new Error("caller stopped identity verification");
  const verifier = new PythonServerIdentityVerifier({
    fetch: async () => new Promise<IdentityResponse>(() => undefined),
  });
  const result = verifier.verify({
    runtime: "vllm",
    healthEndpoint: "http://127.0.0.1:8000/health",
    expectedModelId: "model",
    expectedModel: "model",
    signal: controller.signal,
  });

  controller.abort(reason);
  await assert.rejects(result, (error: unknown) => error === reason);
});

function jsonResponse(status: number, body: unknown): IdentityResponse {
  return {
    status,
    json: async () => body,
  };
}
