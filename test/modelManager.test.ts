import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ModelManager } from "../src/application/modelManager.js";
import { AlriError } from "../src/domain/errors.js";
import {
  HttpClient,
  type FetchFunction,
} from "../src/infrastructure/http/index.js";

test("registers and resolves a local GGUF without copying by default", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const modelsDirectory = join(directory, "managed-models");
  const filePath = join(directory, "demo.gguf");
  const payload = createGguf(3, "local-model");
  await writeFile(filePath, payload);
  const manager = createManager(modelsDirectory, directory);

  const record = await manager.register({
    name: "demo",
    reference: "./demo.gguf",
  });

  assert.equal(record.sourceKind, "local");
  assert.equal(record.source, filePath);
  assert.equal(record.localPath, filePath);
  assert.equal(record.managed, false);
  assert.equal(record.sha256, digest(payload));
  assert.equal(record.byteLength, payload.byteLength);
  assert.equal(record.ggufVersion, 3);

  const resolved = await manager.resolve("demo");
  assert.equal(resolved.name, "demo");
  assert.equal(resolved.localPath, filePath);
  assert.equal(resolved.managed, false);
  assert.equal(resolved.sha256, digest(payload));
});

test("copies a local model into a content-addressed blob only when requested", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const modelsDirectory = join(directory, "managed-models");
  const filePath = join(directory, "copy-source.gguf");
  const payload = createGguf(2, "copied-model");
  const sha256 = digest(payload);
  await writeFile(filePath, payload);
  const manager = createManager(modelsDirectory, directory);

  const record = await manager.register({
    name: "copied",
    reference: filePath,
    copy: true,
    expectedSha256: `sha256:${sha256.toUpperCase()}`,
  });

  const expectedPath = join(
    modelsDirectory,
    "blobs",
    "sha256",
    `${sha256}.gguf`,
  );
  assert.equal(record.source, filePath);
  assert.equal(record.localPath, expectedPath);
  assert.equal(record.managed, true);
  assert.equal(record.sha256, sha256);
  assert.deepEqual(await readFile(expectedPath), payload);
});

test("cancels an in-flight local model copy and removes its partial file", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const modelsDirectory = join(directory, "managed-models");
  const filePath = join(directory, "large-copy-source.gguf");
  await writeFile(filePath, createGguf(3, "copy cancellation"));
  await truncate(filePath, 512 * 1024 * 1024);
  const manager = new ModelManager({
    paths: { modelsDirectory },
    workingDirectory: directory,
    createId: () => "cancel-copy",
  });
  const controller = new AbortController();
  const cancellation = new Error("stop model copy");
  const temporaryPath = join(
    modelsDirectory,
    "downloads",
    "cancel-copy.gguf",
  );

  const registration = manager.register({
    name: "cancelled-copy",
    reference: filePath,
    copy: true,
    signal: controller.signal,
  });
  await waitForPath(temporaryPath);
  controller.abort(cancellation);

  await assert.rejects(
    registration,
    (error: unknown) => error === cancellation,
  );
  await assert.rejects(stat(temporaryPath), { code: "ENOENT" });
  assert.deepEqual(await manager.list(), []);
});

test("revalidates an expected digest for a registered external model", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const filePath = join(directory, "pinned.gguf");
  const original = createGguf(3, "original");
  const changed = createGguf(3, "tampered");
  assert.equal(original.byteLength, changed.byteLength);
  await writeFile(filePath, original);
  const manager = createManager(join(directory, "models"), directory);
  await manager.register({
    name: "pinned",
    reference: filePath,
    expectedSha256: digest(original),
  });
  await writeFile(filePath, changed);

  await assert.rejects(
    manager.resolve("pinned"),
    (error: unknown) => {
      assertAlriError(error, "integrityMismatch");
      assert.match(error.message, /SHA-256 mismatch/u);
      return true;
    },
  );
});

test("refuses a registration collision and replaces only with force", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const firstPath = join(directory, "first.gguf");
  const secondPath = join(directory, "second.gguf");
  await writeFile(firstPath, createGguf(2, "first"));
  await writeFile(secondPath, createGguf(3, "second"));
  const manager = createManager(join(directory, "models"), directory);
  await manager.register({ name: "active", reference: firstPath });

  await assert.rejects(
    manager.register({ name: "active", reference: secondPath }),
    (error: unknown) => {
      assertAlriError(error, "invalidArguments");
      assert.match(error.message, /already registered/u);
      return true;
    },
  );
  assert.equal((await manager.resolve("active")).localPath, firstPath);

  await manager.register({
    name: "active",
    reference: secondPath,
    force: true,
  });
  assert.equal((await manager.resolve("active")).localPath, secondPath);
});

test("streams HTTP models into content-addressed storage and reuses a verified digest", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const modelsDirectory = join(directory, "models");
  const payload = createGguf(3, "remote-http-model");
  const sha256 = digest(payload);
  let fetchCalls = 0;
  const fetchFunction: FetchFunction = (async () => {
    fetchCalls += 1;
    return streamedResponse(payload);
  }) as FetchFunction;
  const manager = createManager(
    modelsDirectory,
    directory,
    new HttpClient({ fetch: fetchFunction }),
  );

  const record = await manager.register({
    name: "remote",
    reference: "https://models.example.test/demo",
    expectedSha256: sha256,
  });

  const expectedPath = join(
    modelsDirectory,
    "blobs",
    "sha256",
    `${sha256}.gguf`,
  );
  assert.equal(record.localPath, expectedPath);
  assert.equal(record.managed, true);
  assert.equal(record.sha256, sha256);
  assert.equal(fetchCalls, 1);
  assert.deepEqual(await readFile(expectedPath), payload);

  const resolved = await manager.resolve("https://models.example.test/demo", {
    expectedSha256: sha256,
  });
  assert.equal(resolved.localPath, expectedPath);
  assert.equal(fetchCalls, 1);
});

test("uses Hugging Face LFS integrity metadata without persisting HF_TOKEN", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const modelsDirectory = join(directory, "models");
  const payload = createGguf(3, "hugging-face-model");
  const sha256 = digest(payload);
  const requests: { url: string; authorization: string | null }[] = [];
  const fetchFunction: FetchFunction = (async (input, init) => {
    const url = String(input);
    requests.push({
      url,
      authorization: new Headers(init?.headers).get("authorization"),
    });
    if (new URL(url).pathname.startsWith("/api/models/")) {
      return Response.json({
        siblings: [
          {
            rfilename: "nested/model.gguf",
            lfs: { sha256, size: payload.byteLength, pointerSize: 130 },
          },
        ],
      });
    }
    return streamedResponse(payload);
  }) as FetchFunction;
  const manager = new ModelManager({
    paths: { modelsDirectory },
    httpClient: new HttpClient({ fetch: fetchFunction }),
    environment: { HF_TOKEN: "private-token" },
    workingDirectory: directory,
    now: () => new Date("2026-08-04T00:00:00.000Z"),
  });

  const record = await manager.register({
    name: "hf-model",
    reference:
      "hf://owner/repository/nested/model.gguf?revision=dev%2Fbranch",
  });

  assert.equal(record.sha256, sha256);
  assert.equal(
    record.source,
    "hf://owner/repository/nested/model.gguf?revision=dev%2Fbranch",
  );
  assert.equal(requests.length, 2);
  assert.ok(requests[0]?.url.includes("/api/models/owner/repository/revision/dev%2Fbranch"));
  assert.ok(requests[1]?.url.includes("/owner/repository/resolve/dev%2Fbranch/nested/model.gguf"));
  assert.deepEqual(
    requests.map((request) => request.authorization),
    ["Bearer private-token", "Bearer private-token"],
  );
  const registryContents = await readFile(
    join(modelsDirectory, "registry.json"),
    "utf8",
  );
  assert.equal(registryContents.includes("private-token"), false);
  assert.equal(registryContents.includes("HF_TOKEN"), false);
});

test("resolves a compact Hugging Face quantization reference", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const payload = createGguf(3, "compact-hugging-face-model");
  const sha256 = digest(payload);
  const requests: string[] = [];
  const fetchFunction: FetchFunction = (async (input) => {
    const url = String(input);
    requests.push(url);
    if (new URL(url).pathname.startsWith("/api/models/")) {
      return Response.json({
        siblings: [
          { rfilename: "README.md" },
          { rfilename: "Qwen3.5-4B-Q4_K_M.gguf" },
          {
            rfilename: "Qwen3.5-4B-Q8_0.gguf",
            lfs: { sha256, size: payload.byteLength },
          },
        ],
      });
    }
    return streamedResponse(payload);
  }) as FetchFunction;
  const manager = createManager(
    join(directory, "models"),
    directory,
    new HttpClient({ fetch: fetchFunction }),
  );

  const resolved = await manager.resolve(
    "unsloth/Qwen3.5-4B-GGUF@Q8_0",
  );

  assert.equal(resolved.sourceKind, "huggingFace");
  assert.equal(resolved.source, "unsloth/Qwen3.5-4B-GGUF@Q8_0");
  assert.equal(resolved.sha256, sha256);
  assert.equal(requests.length, 2);
  assert.ok(
    requests[1]?.includes(
      "/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q8_0.gguf",
    ),
  );
});

test("rejects an ambiguous compact Hugging Face quantization", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const fetchFunction: FetchFunction = (async () =>
    Response.json({
      siblings: [
        { rfilename: "first/model-Q8_0.gguf" },
        { rfilename: "second/model-Q8_0.gguf" },
      ],
    })) as FetchFunction;
  const manager = createManager(
    join(directory, "models"),
    directory,
    new HttpClient({ fetch: fetchFunction }),
  );

  await assert.rejects(
    manager.resolve("owner/model-GGUF@Q8_0"),
    (error: unknown) => {
      assertAlriError(error, "invalidArguments");
      assert.match(error.message, /ambiguous/u);
      return true;
    },
  );
});

test("rejects a user digest that conflicts with Hugging Face LFS metadata before download", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const payload = createGguf(3, "metadata-model");
  const sha256 = digest(payload);
  let fetchCalls = 0;
  const fetchFunction: FetchFunction = (async () => {
    fetchCalls += 1;
    return Response.json({
      siblings: [
        {
          rfilename: "model.gguf",
          lfs: { sha256, size: payload.byteLength },
        },
      ],
    });
  }) as FetchFunction;
  const manager = createManager(
    join(directory, "models"),
    directory,
    new HttpClient({ fetch: fetchFunction }),
  );

  await assert.rejects(
    manager.resolve("hf://owner/repository/model.gguf", {
      expectedSha256: "0".repeat(64),
    }),
    (error: unknown) => {
      assertAlriError(error, "integrityMismatch");
      assert.match(error.message, /does not match Hugging Face LFS metadata/u);
      return true;
    },
  );
  assert.equal(fetchCalls, 1);
});

test("falls back to direct Hugging Face download when metadata is unavailable", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const payload = createGguf(1, "metadata-fallback");
  let fetchCalls = 0;
  const fetchFunction: FetchFunction = (async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return new Response("unavailable", { status: 503 });
    }
    return streamedResponse(payload);
  }) as FetchFunction;
  const manager = createManager(
    join(directory, "models"),
    directory,
    new HttpClient({ fetch: fetchFunction }),
  );

  const resolved = await manager.resolve("hf://owner/repository/model.gguf");

  assert.equal(resolved.sha256, digest(payload));
  assert.equal(resolved.ggufVersion, 1);
  assert.equal(fetchCalls, 2);
});

test("serializes concurrent downloads with a source FileLock", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const payload = createGguf(3, "concurrent-model");
  let releaseFetch: (() => void) | undefined;
  let reportStarted: (() => void) | undefined;
  const started = new Promise<void>((resolveStarted) => {
    reportStarted = resolveStarted;
  });
  const fetchGate = new Promise<void>((resolveFetch) => {
    releaseFetch = resolveFetch;
  });
  let fetchCalls = 0;
  const fetchFunction: FetchFunction = (async () => {
    fetchCalls += 1;
    reportStarted?.();
    await fetchGate;
    return streamedResponse(payload);
  }) as FetchFunction;
  const httpClient = new HttpClient({ fetch: fetchFunction });
  const modelsDirectory = join(directory, "models");
  const source = "https://models.example.test/concurrent.gguf";
  const firstManager = createManager(modelsDirectory, directory, httpClient);
  const secondManager = createManager(modelsDirectory, directory, httpClient);
  const firstResolution = firstManager.resolve(source);
  await started;

  try {
    await assert.rejects(
      secondManager.resolve(source),
      /Another ALRI operation holds/u,
    );
  } finally {
    releaseFetch?.();
  }

  await firstResolution;
  assert.equal(fetchCalls, 1);
  await assert.rejects(
    stat(join(modelsDirectory, "locks", `${digest(source)}.lock`)),
    { code: "ENOENT" },
  );
});

test("rejects invalid downloaded data without registering it", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const fetchFunction: FetchFunction = (async () =>
    new Response("not a GGUF model")) as FetchFunction;
  const manager = createManager(
    join(directory, "models"),
    directory,
    new HttpClient({ fetch: fetchFunction }),
  );

  await assert.rejects(
    manager.register({
      name: "invalid",
      reference: "https://models.example.test/invalid.bin",
    }),
    /not a GGUF/u,
  );
  assert.deepEqual(await manager.list(), []);
});

function createManager(
  modelsDirectory: string,
  workingDirectory: string,
  httpClient?: HttpClient,
): ModelManager {
  return new ModelManager({
    paths: { modelsDirectory },
    ...(httpClient === undefined ? {} : { httpClient }),
    workingDirectory,
    now: () => new Date("2026-08-04T00:00:00.000Z"),
  });
}

function createGguf(version: number, contents: string): Buffer {
  const header = Buffer.alloc(24);
  header.write("GGUF", 0, "ascii");
  header.writeUInt32LE(version, 4);
  return Buffer.concat([header, Buffer.from(contents)]);
}

function digest(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function streamedResponse(payload: Uint8Array): Response {
  const midpoint = Math.max(1, Math.floor(payload.byteLength / 2));
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(payload.slice(0, midpoint));
      controller.enqueue(payload.slice(midpoint));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-length": String(payload.byteLength) },
  });
}

async function createTemporaryDirectory(
  context: test.TestContext,
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "alri-model-manager-"));
  context.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function assertAlriError(
  error: unknown,
  code: AlriError["code"],
): asserts error is AlriError {
  assert.ok(error instanceof AlriError);
  assert.equal(error.code, code);
}

async function waitForPath(filePath: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    try {
      await stat(filePath);
      return;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  throw new Error(`Timed out waiting for ${filePath}.`);
}
