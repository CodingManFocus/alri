import assert from "node:assert/strict";
import test from "node:test";

import {
  formatHuggingFaceReference,
  parseModelReference,
} from "../src/domain/model.js";

test("parses local model paths", () => {
  const reference = parseModelReference("./models/demo.gguf", "/workspace");

  assert.deepEqual(reference, {
    kind: "local",
    path: "/workspace/models/demo.gguf",
    original: "./models/demo.gguf",
  });
});

test("parses explicit Hugging Face GGUF files", () => {
  const reference = parseModelReference(
    "hf://ggml-org/gemma-3-GGUF/gemma-Q4_K_M.gguf?revision=b123",
  );

  assert.equal(reference.kind, "huggingFace");
  if (reference.kind === "huggingFace" && "filePath" in reference) {
    assert.equal(reference.repository, "ggml-org/gemma-3-GGUF");
    assert.equal(reference.filePath, "gemma-Q4_K_M.gguf");
    assert.equal(reference.revision, "b123");
    assert.equal(
      formatHuggingFaceReference(reference),
      "hf://ggml-org/gemma-3-GGUF/gemma-Q4_K_M.gguf?revision=b123",
    );
  } else {
    assert.fail("expected an explicit Hugging Face file reference");
  }
});

test("parses compact Hugging Face quantization references", () => {
  const reference = parseModelReference("unsloth/Qwen3.5-4B-GGUF@Q8_0");

  assert.deepEqual(reference, {
    kind: "huggingFace",
    repository: "unsloth/Qwen3.5-4B-GGUF",
    selector: "Q8_0",
    revision: "main",
    original: "unsloth/Qwen3.5-4B-GGUF@Q8_0",
  });
  if (reference.kind === "huggingFace") {
    assert.equal(
      formatHuggingFaceReference(reference),
      "unsloth/Qwen3.5-4B-GGUF@Q8_0",
    );
  }
});

test("requires an explicit GGUF file for Hugging Face", () => {
  assert.throws(
    () => parseModelReference("hf://ggml-org/gemma-3-GGUF"),
    /explicit file/u,
  );
});

test("rejects credentials embedded in HTTP URLs", () => {
  assert.throws(
    () => parseModelReference("https://token@example.com/model.gguf"),
    /Credentials are not allowed/u,
  );
});

test("expands a home-relative model path", () => {
  const reference = parseModelReference(
    "~/models/demo.gguf",
    "/workspace",
    "/users/alri",
  );

  assert.equal(reference.kind, "local");
  if (reference.kind === "local") {
    assert.equal(reference.path, "/users/alri/models/demo.gguf");
  }
});

test("rejects unsupported URL schemes and ambiguous GGUF aliases", () => {
  assert.throws(
    () => parseModelReference("ftp://example.test/model.gguf"),
    /Only HTTP\(S\) and hf:\/\//u,
  );
  assert.throws(
    () => parseModelReference("constructor"),
    /must not be reserved/u,
  );
  assert.throws(
    () => parseModelReference("toString"),
    /must not be reserved/u,
  );
});

test("rejects unsupported or repeated Hugging Face query parameters", () => {
  assert.throws(
    () => parseModelReference("hf://owner/repo/model.gguf?download=true"),
    /Only one revision/u,
  );
  assert.throws(
    () =>
      parseModelReference(
        "hf://owner/repo/model.gguf?revision=main&revision=other",
      ),
    /Only one revision/u,
  );
  assert.throws(
    () => parseModelReference("hf://owner/repo/model.gguf?revision="),
    /revision is invalid/u,
  );
});
