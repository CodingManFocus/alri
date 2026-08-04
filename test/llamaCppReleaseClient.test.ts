import assert from "node:assert/strict";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import {
  LlamaCppReleaseClient,
  parseLlamaCppRelease,
  type LlamaCppFetch,
} from "../src/runtime/llamaCpp/llamaCppReleaseClient.js";

const digest = `sha256:${"a".repeat(64)}`;

test("the release client discovers latest and preserves asset metadata", async () => {
  const requests: { readonly url: string; readonly init: RequestInit | undefined }[] = [];
  const fetchStub: LlamaCppFetch = async (input, init) => {
    requests.push({ url: String(input), init });
    return Response.json(releaseFixture("b9637"));
  };
  const client = new LlamaCppReleaseClient({ fetch: fetchStub });

  const release = await client.getRelease();

  assert.equal(
    requests[0]?.url,
    "https://api.github.com/repos/ggml-org/llama.cpp/releases/latest",
  );
  assert.equal(requests[0]?.init?.method, "GET");
  assert.equal(release.tag, "b9637");
  assert.equal(release.url, "https://github.com/ggml-org/llama.cpp/releases/tag/b9637");
  assert.equal(release.publishedAt, "2026-06-14T18:50:23Z");
  assert.equal(release.isDraft, false);
  assert.equal(release.isPrerelease, false);
  assert.deepEqual(release.assets[0], {
    name: "llama-b9637-bin-macos-arm64.tar.gz",
    url: "https://github.com/ggml-org/llama.cpp/releases/download/b9637/llama-b9637-bin-macos-arm64.tar.gz",
    size: 10_586_927,
    digest,
  });
});

test("the release client forwards cancellation and injected GitHub headers", async () => {
  const abortController = new AbortController();
  let receivedInit: RequestInit | undefined;
  const fetchStub: LlamaCppFetch = async (_input, init) => {
    receivedInit = init;
    return Response.json(releaseFixture("b9637"));
  };
  const client = new LlamaCppReleaseClient({
    fetch: fetchStub,
    token: "github-token",
    userAgent: "alri-test/1.0",
    headers: { "x-test-header": "test-value" },
  });

  await client.getLatestRelease(abortController.signal);

  const headers = new Headers(receivedInit?.headers);
  assert.equal(receivedInit?.signal, abortController.signal);
  assert.equal(headers.get("authorization"), "Bearer github-token");
  assert.equal(headers.get("user-agent"), "alri-test/1.0");
  assert.equal(headers.get("x-test-header"), "test-value");
});

test("the release client encodes an exact tag in the GitHub endpoint", async () => {
  let requestedUrl = "";
  const fetchStub: LlamaCppFetch = async (input) => {
    requestedUrl = String(input);
    return Response.json(releaseFixture("b9637+test"));
  };
  const client = new LlamaCppReleaseClient({
    fetch: fetchStub,
    apiBaseUrl: "https://github.example.test/api/",
  });

  const release = await client.getReleaseByTag("b9637+test");

  assert.equal(release.tag, "b9637+test");
  assert.equal(
    requestedUrl,
    "https://github.example.test/api/repos/ggml-org/llama.cpp/releases/tags/b9637%2Btest",
  );
});

test("the release client rejects a mismatched tag response", async () => {
  const fetchStub: LlamaCppFetch = async () =>
    Response.json(releaseFixture("b9638"));
  const client = new LlamaCppReleaseClient({ fetch: fetchStub });

  await assert.rejects(client.getRelease("b9637"), (error: unknown) => {
    assert.ok(error instanceof AlriError);
    assert.equal(error.code, "stateInvalid");
    assert.match(error.message, /does not match requested tag/u);
    return true;
  });
});

test("the release parser rejects malformed asset metadata", () => {
  const fixture = releaseFixture("b9637");
  const malformed = {
    ...fixture,
    assets: [
      {
        ...fixture.assets[0],
        size: -1,
        digest: "sha256:not-a-digest",
      },
    ],
  };

  assert.throws(() => parseLlamaCppRelease(malformed), (error: unknown) => {
    assert.ok(error instanceof AlriError);
    assert.equal(error.code, "stateInvalid");
    assert.match(error.message, /size must be a non-negative safe integer/u);
    return true;
  });
});

test("the release parser requires every external field it consumes", () => {
  const fixture = releaseFixture("b9637");
  const assetWithoutDigest = { ...fixture.assets[0] } as Record<string, unknown>;
  delete assetWithoutDigest.digest;

  assert.throws(
    () =>
      parseLlamaCppRelease({
        ...fixture,
        assets: [assetWithoutDigest],
      }),
    (error: unknown) => {
      assert.ok(error instanceof AlriError);
      assert.equal(error.code, "stateInvalid");
      assert.match(error.message, /digest must be null or a SHA-256 digest/u);
      return true;
    },
  );
});

test("the release client translates GitHub HTTP errors", async () => {
  const fetchStub: LlamaCppFetch = async () =>
    new Response("not found", { status: 404 });
  const client = new LlamaCppReleaseClient({ fetch: fetchStub });

  await assert.rejects(client.getRelease("missing"), (error: unknown) => {
    assert.ok(error instanceof AlriError);
    assert.equal(error.code, "downloadFailed");
    assert.match(error.message, /HTTP 404/u);
    return true;
  });
});

function releaseFixture(tag: string) {
  const name = `llama-${tag}-bin-macos-arm64.tar.gz`;
  return {
    tag_name: tag,
    html_url: `https://github.com/ggml-org/llama.cpp/releases/tag/${tag}`,
    published_at: "2026-06-14T18:50:23Z",
    draft: false,
    prerelease: false,
    assets: [
      {
        name,
        browser_download_url: `https://github.com/ggml-org/llama.cpp/releases/download/${tag}/${name}`,
        size: 10_586_927,
        digest,
      },
    ],
  };
}
