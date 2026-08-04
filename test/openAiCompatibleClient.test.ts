import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";

import {
  createOpenAiCompatibleClient,
  type AlriAbortSignal,
  type OpenAiCompatibleFetch,
  type OpenAiCompatibleFetchInit,
} from "../src/api/openAiCompatibleClient.js";
import { AlriError } from "../src/domain/errors.js";

test("normalizes root and /v1 base URLs and sends bounded authenticated model requests", async () => {
  const requestedUrls: string[] = [];
  let requestInit: OpenAiCompatibleFetchInit | undefined;
  const fetchStub: OpenAiCompatibleFetch = async (input, init) => {
    requestedUrls.push(String(input));
    requestInit = init;
    return Response.json({
      object: "list",
      data: [
        {
          id: "tiny",
          object: "model",
          created: 1_700_000_000,
          owned_by: "llamacpp",
          runtime_extension: { context_length: 4_096 },
        },
      ],
      runtime: "llama.cpp",
    });
  };
  const client = createOpenAiCompatibleClient({
    baseUrl: "https://runtime.example.test/v1///",
    apiKey: "local-secret",
    fetch: fetchStub,
  });

  const result = await client.listModels();

  assert.deepEqual(requestedUrls, [
    "https://runtime.example.test/v1/models",
  ]);
  assert.equal(requestInit?.method, "GET");
  assert.equal(requestInit?.redirect, "manual");
  assert.equal(requestInit?.credentials, "omit");
  const headers = new Headers(requestInit?.headers);
  assert.equal(headers.get("accept"), "application/json");
  assert.equal(headers.get("authorization"), "Bearer local-secret");
  assert.equal(headers.get("content-type"), null);
  assert.deepEqual(result.data[0], {
    id: "tiny",
    object: "model",
    created: 1_700_000_000,
    ownedBy: "llamacpp",
    raw: {
      id: "tiny",
      object: "model",
      created: 1_700_000_000,
      owned_by: "llamacpp",
      runtime_extension: { context_length: 4_096 },
    },
  });
  assert.equal(result.raw.runtime, "llama.cpp");

  requestedUrls.length = 0;
  await createOpenAiCompatibleClient({
    baseUrl: "https://runtime.example.test////",
    fetch: fetchStub,
  }).listModels();
  assert.deepEqual(requestedUrls, [
    "https://runtime.example.test/v1/models",
  ]);
});

test("maps camelCase chat options to the non-streaming OpenAI wire format", async () => {
  let requestedUrl = "";
  let requestInit: OpenAiCompatibleFetchInit | undefined;
  const fetchStub: OpenAiCompatibleFetch = async (input, init) => {
    requestedUrl = String(input);
    requestInit = init;
    return Response.json({
      id: "chatcmpl-vllm",
      object: "chat.completion",
      created: 1_700_000_001,
      model: "served-model",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "Hello from vLLM",
            reasoning_content: "internal",
          },
          finish_reason: "stop",
          stop_reason: null,
        },
      ],
      usage: {
        prompt_tokens: 4,
        completion_tokens: 3,
        total_tokens: 7,
        num_cached_tokens: 2,
      },
      kv_transfer_params: { enabled: false },
    });
  };
  const client = createOpenAiCompatibleClient({
    baseUrl: "http://127.0.0.1:8080",
    fetch: fetchStub,
  });

  const result = await client.chat({
    model: "served-model",
    messages: [
      { role: "developer", content: "Be concise." },
      { role: "user", content: "Hello", name: "caller" },
    ],
    maxTokens: 64,
    temperature: 0.25,
    topP: 0.9,
    n: 1,
    stop: ["END"],
    presencePenalty: 0.1,
    frequencyPenalty: -0.2,
    seed: 7,
    logprobs: true,
    topLogprobs: 3,
    user: "local-user",
    responseFormat: { type: "jsonObject" },
    stream: false,
  });

  assert.equal(requestedUrl, "http://127.0.0.1:8080/v1/chat/completions");
  assert.equal(requestInit?.method, "POST");
  assert.equal(new Headers(requestInit?.headers).get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(String(requestInit?.body)), {
    model: "served-model",
    messages: [
      { role: "developer", content: "Be concise." },
      { role: "user", content: "Hello", name: "caller" },
    ],
    stream: false,
    max_tokens: 64,
    temperature: 0.25,
    top_p: 0.9,
    n: 1,
    stop: ["END"],
    presence_penalty: 0.1,
    frequency_penalty: -0.2,
    seed: 7,
    logprobs: true,
    top_logprobs: 3,
    user: "local-user",
    response_format: { type: "json_object" },
  });
  assert.equal(result.choices[0]?.finishReason, "stop");
  assert.equal(result.choices[0]?.message.content, "Hello from vLLM");
  assert.equal(
    result.choices[0]?.message.raw.reasoning_content,
    "internal",
  );
  assert.deepEqual(result.usage, {
    promptTokens: 4,
    completionTokens: 3,
    totalTokens: 7,
    raw: {
      prompt_tokens: 4,
      completion_tokens: 3,
      total_tokens: 7,
      num_cached_tokens: 2,
    },
  });
  assert.deepEqual(result.raw.kv_transfer_params, { enabled: false });
});

test("accepts a minimal llama.cpp chat response while retaining extensions", async () => {
  const client = createOpenAiCompatibleClient({
    baseUrl: "http://localhost:8080/v1",
    fetch: async () =>
      Response.json({
        object: "chat.completion",
        model: "tiny",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "llama" },
            finish_reason: "stop",
          },
        ],
        timings: { predicted_ms: 12.5 },
      }),
  });

  const response = await client.chat({
    model: "tiny",
    messages: [{ role: "user", content: "say llama" }],
  });

  assert.equal(response.id, undefined);
  assert.equal(response.created, undefined);
  assert.equal(response.usage, undefined);
  assert.equal(response.choices[0]?.finishReason, "stop");
  assert.deepEqual(response.raw.timings, { predicted_ms: 12.5 });
});

test("rejects unsafe configuration and streaming before invoking fetch", async () => {
  let fetchCount = 0;
  const fetchStub: OpenAiCompatibleFetch = async () => {
    fetchCount += 1;
    return Response.json({ object: "list", data: [] });
  };

  assert.throws(
    () =>
      createOpenAiCompatibleClient({
        baseUrl: "https://user:secret@example.test",
        fetch: fetchStub,
      }),
    /embedded credentials/u,
  );
  assert.throws(
    () =>
      createOpenAiCompatibleClient({
        baseUrl: "https://example.test",
        apiKey: "secret\r\nX-Leak: yes",
        fetch: fetchStub,
      }),
    /apiKey/u,
  );
  assert.throws(
    () =>
      createOpenAiCompatibleClient({
        baseUrl: "https://example.test/proxy",
        fetch: fetchStub,
      }),
    /path must be/u,
  );

  const client = createOpenAiCompatibleClient({
    baseUrl: "https://example.test",
    fetch: fetchStub,
  });
  await assert.rejects(
    client.chat({
      model: "tiny",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    }),
    /Streaming chat is not supported/u,
  );
  assert.equal(fetchCount, 0);
});

test("rejects inherited client and chat properties", async () => {
  assert.throws(
    () =>
      createOpenAiCompatibleClient(
        Object.assign(Object.create({ apiKey: "inherited" }), {
          baseUrl: "https://example.test",
        }) as {
          readonly baseUrl: string;
        },
      ),
    /inherited property apiKey/u,
  );

  const client = createOpenAiCompatibleClient({
    baseUrl: "https://example.test",
    fetch: async () => Response.json({ object: "list", data: [] }),
  });
  await assert.rejects(
    client.chat(
      Object.assign(Object.create({ model: "inherited" }), {
        messages: [{ role: "user", content: "hello" }],
      }) as {
        readonly model: string;
        readonly messages: readonly [{
          readonly role: "user";
          readonly content: string;
        }];
      },
    ),
    /inherited property model/u,
  );
});

test("refuses redirects without forwarding authorization", async () => {
  const calls: Array<{
    readonly url: string;
    readonly authorization: string | null;
    readonly redirect: RequestRedirect | undefined;
  }> = [];
  const client = createOpenAiCompatibleClient({
    baseUrl: "https://runtime.example.test",
    apiKey: "do-not-leak",
    fetch: async (input, init) => {
      calls.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        redirect: init?.redirect,
      });
      return new Response(null, {
        status: 307,
        headers: { location: "https://attacker.example/steal" },
      });
    },
  });

  await assert.rejects(client.listModels(), /Refused redirect/u);
  assert.deepEqual(calls, [
    {
      url: "https://runtime.example.test/v1/models",
      authorization: "Bearer do-not-leak",
      redirect: "manual",
    },
  ]);
});

test("preserves caller cancellation even when fetch ignores AbortSignal", async () => {
  const controller = new AbortController();
  const expectedReason = new Error("caller cancelled inference");
  let requestSignal: AlriAbortSignal | null | undefined;
  let notifyFetchStarted: () => void = () => undefined;
  const fetchStarted = new Promise<void>((resolvePromise) => {
    notifyFetchStarted = resolvePromise;
  });
  const client = createOpenAiCompatibleClient({
    baseUrl: "http://127.0.0.1:8080",
    fetch: async (_input, init) => {
      requestSignal = init?.signal;
      notifyFetchStarted();
      return new Promise<Response>(() => undefined);
    },
  });

  const result = client.listModels({ signal: controller.signal });
  await fetchStarted;
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  controller.abort(expectedReason);

  await assert.rejects(result, (error: unknown) => error === expectedReason);
  assert.equal(requestSignal?.aborted, true);
  assert.equal(requestSignal?.reason, expectedReason);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("does not invoke fetch for an already aborted request", async () => {
  const controller = new AbortController();
  const expectedReason = new Error("already cancelled");
  controller.abort(expectedReason);
  let fetchCount = 0;
  const client = createOpenAiCompatibleClient({
    baseUrl: "http://127.0.0.1:8080",
    fetch: async () => {
      fetchCount += 1;
      return Response.json({ object: "list", data: [] });
    },
  });

  await assert.rejects(
    client.listModels({ signal: controller.signal }),
    (error: unknown) => error === expectedReason,
  );
  assert.equal(fetchCount, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("enforces default and per-request timeouts when fetch does not settle", async () => {
  const receivedSignals: AbortSignal[] = [];
  const client = createOpenAiCompatibleClient({
    baseUrl: "http://127.0.0.1:8080",
    defaultTimeoutMilliseconds: 15,
    fetch: async (_input, init) => {
      if (init?.signal instanceof AbortSignal) {
        receivedSignals.push(init.signal);
      }
      return new Promise<Response>(() => undefined);
    },
  });

  await assert.rejects(
    client.listModels({ timeoutMilliseconds: 10 }),
    (error: unknown) => {
      assertAlriError(error, "downloadFailed");
      assert.match(error.message, /timed out after 10 ms/u);
      return true;
    },
  );
  assert.equal(receivedSignals[0]?.aborted, true);

  await assert.rejects(client.listModels(), (error: unknown) => {
    assertAlriError(error, "downloadFailed");
    assert.match(error.message, /timed out after 15 ms/u);
    return true;
  });
  assert.equal(receivedSignals[1]?.aborted, true);
});

test("bounds non-success diagnostics and cancels the remaining body", async () => {
  let bodyCancelled = 0;
  const diagnostic = `rate limited\n${"x".repeat(10_000)}`;
  const client = createOpenAiCompatibleClient({
    baseUrl: "https://runtime.example.test",
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(diagnostic));
          },
          cancel() {
            bodyCancelled += 1;
          },
        }),
        { status: 429, statusText: "Too Many Requests" },
      ),
  });

  await assert.rejects(client.listModels(), (error: unknown) => {
    assertAlriError(error, "downloadFailed");
    assert.match(error.message, /HTTP 429 Too Many Requests/u);
    assert.match(error.message, /rate limited/u);
    assert.match(error.message, /…$/u);
    assert.ok(error.message.length < 4_500);
    return true;
  });
  assert.equal(bodyCancelled, 1);
});

test("fails closed on malformed JSON, core schema violations, and oversized streams", async (context) => {
  await context.test("malformed JSON", async () => {
    const client = createOpenAiCompatibleClient({
      baseUrl: "https://runtime.example.test",
      fetch: async () =>
        new Response("{not-json", {
          headers: { "content-type": "application/json" },
        }),
    });
    await assert.rejects(client.listModels(), /not valid JSON/u);
  });

  await context.test("invalid chat schema", async () => {
    const client = createOpenAiCompatibleClient({
      baseUrl: "https://runtime.example.test",
      fetch: async () =>
        Response.json({
          object: "chat.completion",
          model: "tiny",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "missing finish" },
            },
          ],
        }),
    });
    await assert.rejects(
      client.chat({
        model: "tiny",
        messages: [{ role: "user", content: "hello" }],
      }),
      /finish_reason/u,
    );
  });

  await context.test("oversized streamed body", async () => {
    let bodyCancelled = 0;
    const client = createOpenAiCompatibleClient({
      baseUrl: "https://runtime.example.test",
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1));
            },
            cancel() {
              bodyCancelled += 1;
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    });
    await assert.rejects(client.listModels(), /exceeds the 8388608-byte limit/u);
    assert.equal(bodyCancelled, 1);
  });
});

function assertAlriError(
  error: unknown,
  code: AlriError["code"],
): asserts error is AlriError {
  assert.ok(error instanceof AlriError);
  assert.equal(error.code, code);
}
