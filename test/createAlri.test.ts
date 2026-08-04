import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import test from "node:test";

import { AlriError, createAlri } from "../src/index.js";

test("creates the public ALRI ports without touching managed storage", async () => {
  const sandboxDirectory = await mkdtemp(join(tmpdir(), "alri-public-create-"));
  const rootDirectory = join(sandboxDirectory, "managed");
  const workingDirectory = join(sandboxDirectory, "working");
  await mkdir(workingDirectory);

  try {
    const alri = createAlri({ rootDirectory, workingDirectory });

    assert.equal(Object.isFrozen(alri), true);
    assert.equal(Object.isFrozen(alri.paths), true);
    assert.deepEqual(alri.paths, {
      rootDirectory,
      runtimesDirectory: join(rootDirectory, "runtimes"),
      modelsDirectory: join(rootDirectory, "models"),
      logsDirectory: join(rootDirectory, "logs"),
      stateDirectory: join(rootDirectory, "state"),
      temporaryDirectory: join(rootDirectory, "tmp"),
    });
    assert.deepEqual(
      alri.runtimes.descriptors.map((descriptor) => descriptor.name),
      ["llama.cpp", "sglang", "vllm"],
    );
    assert.equal(typeof alri.runtimes.ensure, "function");
    assert.equal(typeof alri.runtimes.install, "function");
    assert.equal(typeof alri.runtimes.list, "function");
    assert.equal(typeof alri.runtimes.getSelected, "function");
    assert.equal(typeof alri.models.register, "function");
    assert.equal(typeof alri.models.resolve, "function");
    assert.equal(typeof alri.models.list, "function");
    assert.equal(typeof alri.servers.start, "function");
    assert.equal(typeof alri.diagnostics.inspect, "function");
    assert.equal(typeof alri.createInferenceClient, "function");

    await assert.rejects(stat(rootDirectory), { code: "ENOENT" });

    assert.deepEqual(await alri.runtimes.list(), []);
    assert.equal(await alri.runtimes.getSelected("llama.cpp"), undefined);
    assert.deepEqual(await alri.models.list(), []);
    assert.throws(
      () => {
        (alri.paths as { rootDirectory: string }).rootDirectory = "/";
      },
      TypeError,
    );
    assert.equal(alri.paths.rootDirectory, rootDirectory);
    const inference = alri.createInferenceClient({
      baseUrl: "http://127.0.0.1:8080",
    });
    assert.equal(typeof inference.listModels, "function");
    assert.equal(typeof inference.chat, "function");

    await assert.rejects(stat(rootDirectory), { code: "ENOENT" });
  } finally {
    await rm(sandboxDirectory, { recursive: true, force: true });
  }
});

test("rejects unsafe or unknown construction options", async () => {
  const sandboxDirectory = await mkdtemp(join(tmpdir(), "alri-public-options-"));
  const filesystemRoot = parse(sandboxDirectory).root;

  try {
    const invalidCases: readonly {
      readonly name: string;
      readonly options: unknown;
      readonly messageFragment: string;
    }[] = [
      {
        name: "relative managed root",
        options: { rootDirectory: "relative/alri" },
        messageFragment: "rootDirectory",
      },
      {
        name: "filesystem root",
        options: { rootDirectory: filesystemRoot },
        messageFragment: "rootDirectory",
      },
      {
        name: "relative working directory",
        options: {
          rootDirectory: join(sandboxDirectory, "managed"),
          workingDirectory: "relative/workspace",
        },
        messageFragment: "workingDirectory",
      },
      {
        name: "unknown option",
        options: {
          rootDirectory: join(sandboxDirectory, "managed"),
          unsafeOption: true,
        },
        messageFragment: "unsupported option unsafeOption",
      },
      {
        name: "GitHub token with surrounding whitespace",
        options: {
          rootDirectory: join(sandboxDirectory, "managed"),
          githubToken: " secret",
        },
        messageFragment: "githubToken",
      },
      {
        name: "Hugging Face token with a newline",
        options: {
          rootDirectory: join(sandboxDirectory, "managed"),
          huggingFaceToken: "line\nbreak",
        },
        messageFragment: "huggingFaceToken",
      },
      {
        name: "inherited managed root",
        options: Object.create({
          rootDirectory: join(sandboxDirectory, "inherited-managed"),
        }) as unknown,
        messageFragment: "inherited option rootDirectory",
      },
    ];

    for (const invalidCase of invalidCases) {
      assert.throws(
        () =>
          createAlri(
            invalidCase.options as Parameters<typeof createAlri>[0],
          ),
        (error: unknown) =>
          error instanceof AlriError &&
          error.code === "invalidArguments" &&
          error.message.includes(invalidCase.messageFragment),
        invalidCase.name,
      );
    }

    await assert.rejects(stat(join(sandboxDirectory, "managed")), {
      code: "ENOENT",
    });
  } finally {
    await rm(sandboxDirectory, { recursive: true, force: true });
  }
});
