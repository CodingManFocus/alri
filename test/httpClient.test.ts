import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import {
  HttpClient,
  type DownloadProgress,
  type FetchFunction,
} from "../src/infrastructure/http/index.js";

test("gets JSON through a manual redirect with the configured user-agent", async (context) => {
  let authorization: string | undefined;
  let userAgent: string | undefined;
  let accept: string | undefined;
  const server = await startServer((request, response) => {
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/json" });
      response.end();
      return;
    }

    authorization = getHeader(request, "authorization");
    userAgent = getHeader(request, "user-agent");
    accept = getHeader(request, "accept");
    writeJson(response, { runtime: "llama.cpp" });
  });
  context.after(server.close);

  let fetchCalls = 0;
  const injectedFetch: FetchFunction = ((input, init) => {
    fetchCalls += 1;
    return globalThis.fetch(input, init);
  }) as FetchFunction;
  const client = new HttpClient({
    fetch: injectedFetch,
    userAgent: "alri-test/1.0",
  });

  const result = await client.getJson<{ runtime: string }>(
    `${server.baseUrl}/redirect`,
    { headers: { authorization: "Bearer local-token" } },
  );

  assert.deepEqual(result, { runtime: "llama.cpp" });
  assert.equal(fetchCalls, 2);
  assert.equal(authorization, "Bearer local-token");
  assert.equal(userAgent, "alri-test/1.0");
  assert.equal(accept, "application/json");
});

test("removes Authorization when a redirect changes host", async (context) => {
  let receivedAuthorization: string | undefined;
  let receivedUserAgent: string | undefined;
  const targetServer = await startServer((request, response) => {
    receivedAuthorization = getHeader(request, "authorization");
    receivedUserAgent = getHeader(request, "user-agent");
    writeJson(response, { ok: true });
  });
  context.after(targetServer.close);

  const redirectServer = await startServer((_request, response) => {
    response.writeHead(302, { location: `${targetServer.baseUrl}/target` });
    response.end();
  });
  context.after(redirectServer.close);

  const client = new HttpClient({ userAgent: "alri-host-test" });
  await client.getJson(`${redirectServer.baseUrl}/redirect`, {
    headers: { authorization: "Bearer must-not-leak" },
  });

  assert.equal(receivedAuthorization, undefined);
  assert.equal(receivedUserAgent, "alri-host-test");
});

test("refuses an HTTPS to HTTP redirect", async () => {
  let fetchCalls = 0;
  const injectedFetch: FetchFunction = (async () => {
    fetchCalls += 1;
    return new Response(null, {
      headers: { location: "http://example.test/insecure" },
      status: 302,
    });
  }) as FetchFunction;
  const client = new HttpClient({ fetch: injectedFetch });

  await assert.rejects(
    client.getJson("https://example.test/secure"),
    (error: unknown) => {
      assertAlriError(error, "downloadFailed");
      assert.match(error.message, /Refused insecure HTTPS to HTTP redirect/);
      return true;
    },
  );
  assert.equal(fetchCalls, 1);
});

test("rejects embedded URL credentials before invoking fetch", async () => {
  let fetchCalls = 0;
  const injectedFetch: FetchFunction = (async () => {
    fetchCalls += 1;
    return new Response("{}", { status: 200 });
  }) as FetchFunction;
  const client = new HttpClient({ fetch: injectedFetch });

  await assert.rejects(
    client.getJson("https://user:secret@example.test/model"),
    (error: unknown) => {
      assertAlriError(error, "invalidArguments");
      assert.match(error.message, /must not contain embedded credentials/);
      return true;
    },
  );
  assert.equal(fetchCalls, 0);
});

test("limits redirects and reports non-success HTTP status", async (context) => {
  let redirectRequests = 0;
  const server = await startServer((request, response) => {
    if (request.url === "/loop") {
      redirectRequests += 1;
      response.writeHead(302, { location: "/loop" });
      response.end();
      return;
    }

    response.writeHead(503, "Unavailable");
    response.end("try later");
  });
  context.after(server.close);
  const client = new HttpClient({ maxRedirects: 2 });

  await assert.rejects(
    client.getJson(`${server.baseUrl}/loop`),
    (error: unknown) => {
      assertAlriError(error, "downloadFailed");
      assert.match(error.message, /redirect limit of 2 exceeded/);
      return true;
    },
  );
  assert.equal(redirectRequests, 3);

  await assert.rejects(
    client.getJson(`${server.baseUrl}/unavailable`),
    (error: unknown) => {
      assertAlriError(error, "downloadFailed");
      assert.match(error.message, /HTTP 503 Unavailable/);
      return true;
    },
  );
});

test("streams a download, reports progress, and atomically replaces the destination", async (context) => {
  const payload = Buffer.from("llama.cpp-runtime-archive");
  const expectedSha256 = createHash("sha256").update(payload).digest("hex");
  const server = await startServer((_request, response) => {
    response.writeHead(200, { "content-length": payload.byteLength });
    response.write(payload.subarray(0, 8));
    setTimeout(() => response.end(payload.subarray(8)), 5);
  });
  context.after(server.close);
  const directory = await createTemporaryDirectory(context);
  const filePath = join(directory, "runtime.tar.gz");
  await writeFile(filePath, "previous-version");
  const progress: DownloadProgress[] = [];
  const client = new HttpClient();

  const result = await client.downloadFile(
    `${server.baseUrl}/runtime.tar.gz`,
    filePath,
    {
      expectedSha256: `sha256:${expectedSha256.toUpperCase()}`,
      expectedSize: payload.byteLength,
      onProgress: (value) => progress.push(value),
    },
  );

  assert.deepEqual(await readFile(filePath), payload);
  assert.equal(await pathExists(`${filePath}.part`), false);
  assert.equal(result.filePath, filePath);
  assert.equal(result.finalUrl, `${server.baseUrl}/runtime.tar.gz`);
  assert.equal(result.sha256, expectedSha256);
  assert.equal(result.size, payload.byteLength);
  assert.deepEqual(progress.at(0), {
    downloadedBytes: 0,
    totalBytes: payload.byteLength,
  });
  assert.deepEqual(progress.at(-1), {
    downloadedBytes: payload.byteLength,
    totalBytes: payload.byteLength,
  });
  assert.ok(progress.length >= 2);
});

test("preserves the destination and removes the partial file on digest mismatch", async (context) => {
  const payload = Buffer.from("corrupted-download");
  const server = await startServer((_request, response) => {
    response.writeHead(200, { "content-length": payload.byteLength });
    response.end(payload);
  });
  context.after(server.close);
  const directory = await createTemporaryDirectory(context);
  const filePath = join(directory, "model.gguf");
  await writeFile(filePath, "known-good-model");
  const client = new HttpClient();

  await assert.rejects(
    client.downloadFile(`${server.baseUrl}/model.gguf`, filePath, {
      expectedSha256: "0".repeat(64),
    }),
    (error: unknown) => {
      assertAlriError(error, "integrityMismatch");
      assert.match(error.message, /SHA-256 mismatch/);
      return true;
    },
  );

  assert.equal(await readFile(filePath, "utf8"), "known-good-model");
  assert.equal(await pathExists(`${filePath}.part`), false);
});

test("rejects an unexpected download size and cleans up", async (context) => {
  const server = await startServer((_request, response) => {
    response.writeHead(200);
    response.end("short");
  });
  context.after(server.close);
  const directory = await createTemporaryDirectory(context);
  const filePath = join(directory, "runtime.bin");
  const client = new HttpClient();

  await assert.rejects(
    client.downloadFile(`${server.baseUrl}/runtime.bin`, filePath, {
      expectedSize: 99,
    }),
    (error: unknown) => {
      assertAlriError(error, "integrityMismatch");
      assert.match(error.message, /size mismatch/);
      return true;
    },
  );
  assert.equal(await pathExists(filePath), false);
  assert.equal(await pathExists(`${filePath}.part`), false);
});

test("times out stalled requests", async (context) => {
  const server = await startServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"tooLate":');
    setTimeout(() => response.end("true}"), 100);
  });
  context.after(server.close);
  const client = new HttpClient({ timeoutMs: 15 });

  await assert.rejects(
    client.getJson(`${server.baseUrl}/slow`),
    (error: unknown) => {
      assertAlriError(error, "downloadFailed");
      assert.match(error.message, /timed out after 15 ms/);
      return true;
    },
  );
});

test("cancels a streaming download and removes its partial file", async (context) => {
  const server = await startServer((_request, response) => {
    response.writeHead(200);
    response.write("first-chunk");
    setTimeout(() => response.end("last-chunk"), 100);
  });
  context.after(server.close);
  const directory = await createTemporaryDirectory(context);
  const filePath = join(directory, "cancelled.bin");
  const controller = new AbortController();
  const client = new HttpClient();

  await assert.rejects(
    client.downloadFile(`${server.baseUrl}/cancelled.bin`, filePath, {
      onProgress: ({ downloadedBytes }) => {
        if (downloadedBytes > 0) {
          controller.abort(new Error("cancel test"));
        }
      },
      signal: controller.signal,
    }),
    (error: unknown) => {
      assertAlriError(error, "downloadFailed");
      assert.match(error.message, /was cancelled/);
      return true;
    },
  );

  assert.equal(await pathExists(filePath), false);
  assert.equal(await pathExists(`${filePath}.part`), false);
});

interface LocalServer {
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

type RequestHandler = (
  request: IncomingMessage,
  response: ServerResponse,
) => void;

async function startServer(handler: RequestHandler): Promise<LocalServer> {
  const server = createServer(handler);
  await listen(server);
  const address = server.address();

  if (address === null || typeof address === "string") {
    throw new Error("The HTTP test server did not bind to a TCP port.");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await closeServer(server);
    },
  };
}

async function listen(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const handleError = (error: Error): void => reject(error);
    server.once("error", handleError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", handleError);
      resolve();
    });
  });
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
    server.closeAllConnections();
  });
}

function writeJson(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function getHeader(
  request: IncomingMessage,
  name: string,
): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value.join(", ") : value;
}

async function createTemporaryDirectory(
  context: { after(hook: () => Promise<void>): void },
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "alri-http-test-"));
  context.after(async () => {
    await rm(directory, { force: true, recursive: true });
  });
  return directory;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return false;
    }

    throw error;
  }
}

function assertAlriError(
  error: unknown,
  code: AlriError["code"],
): asserts error is AlriError {
  assert.ok(error instanceof AlriError);
  assert.equal(error.code, code);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
