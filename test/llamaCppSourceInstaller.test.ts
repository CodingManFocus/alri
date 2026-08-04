import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import type { RuntimeInstallTarget } from "../src/domain/installation.js";
import type { CommandResult, CommandSpec } from "../src/domain/process.js";
import type { ProgressEvent } from "../src/domain/progress.js";
import { resolveAppPaths } from "../src/infrastructure/appPaths.js";
import {
  RuntimeInstallationStore,
  type InstalledRuntime,
} from "../src/infrastructure/runtimeInstallationStore.js";
import type { LlamaCppCommandRunOptions } from "../src/runtime/llamaCpp/llamaCppInstallationVerifier.js";
import { LlamaCppSourceInstaller } from "../src/runtime/llamaCpp/llamaCppSourceInstaller.js";

const firstCommit = "a".repeat(40);
const secondCommit = "b".repeat(40);

test("builds, verifies, records source provenance, selects, and reuses", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-source-install-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const store = new RuntimeInstallationStore(paths);
  const executor = new FakeSourceExecutor(firstCommit);
  const progress: ProgressEvent[] = [];
  const controller = new AbortController();
  const installer = new LlamaCppSourceInstaller({
    paths,
    installationStore: store,
    commandExecutor: executor,
    platform: "linux",
    architecture: "x64",
    createId: () => "first-operation",
    now: () => new Date("2026-08-04T00:00:00.000Z"),
  });

  const installed = await installer.install({
    tag: "b10250",
    backend: "cpu",
    jobs: 3,
    signal: controller.signal,
    onProgress: (event) => progress.push(event),
  });

  assert.equal(executor.records.length, 6);
  assert.deepEqual(
    executor.records.map(({ command }) => command.arguments[0]),
    ["clone", "rev-parse", "rev-parse", "-S", "--build", "--version"],
  );
  assert.ok(
    executor.records.every(({ options }) => options?.signal === controller.signal),
  );
  assert.deepEqual(
    executor.records[4]?.command.arguments.slice(-2),
    ["--parallel", "3"],
  );
  assert.match(installed.manifest.variant ?? "", /^source-[a-f0-9]{12}$/u);
  assert.equal(installed.manifest.version, "b10250");
  assert.equal(installed.manifest.backend, "cpu");
  assert.equal(installed.manifest.executables.server, "files/llama-server");
  assert.equal(installed.manifest.executables.cli, "files/llama-cli");
  assert.equal(installed.manifest.assets[0]?.integrityTrust, "recordedOnly");
  assert.equal(
    installed.manifest.assets[0]?.sourceUrl,
    `https://github.com/ggml-org/llama.cpp/commit/${firstCommit}`,
  );

  const provenanceContents = await readFile(
    join(installed.directory, "source.json"),
    "utf8",
  );
  const provenance = JSON.parse(provenanceContents) as Record<string, unknown>;
  assert.equal(provenance.requestedTag, "b10250");
  assert.equal(provenance.commitSha, firstCommit);
  assert.equal(provenance.buildDialect, "ggmlTools");
  assert.equal(
    installed.manifest.assets[0]?.sha256,
    createHash("sha256").update(provenanceContents).digest("hex"),
  );
  assert.equal(
    installed.manifest.assets[0]?.byteLength,
    Buffer.byteLength(provenanceContents),
  );
  assert.equal(
    (await lstat(join(installed.directory, "files", "llama-server"))).mode &
      0o111,
    0o111,
  );
  assert.equal(
    await readFile(join(installed.directory, "files", "libggml.so"), "utf8"),
    "library",
  );
  const clonedSourceDirectory = executor.records[0]?.command.arguments.at(-1);
  const configuredBuildDirectory = executor.records[3]
    ? argumentAfter(executor.records[3].command.arguments, "-B")
    : undefined;
  assert.ok(clonedSourceDirectory);
  assert.ok(configuredBuildDirectory);
  assert.equal(
    await pathExists(clonedSourceDirectory),
    false,
  );
  assert.equal(await pathExists(configuredBuildDirectory), false);
  assert.equal(
    (await store.getSelected("llama.cpp"))?.directory,
    installed.directory,
  );
  assert.ok(
    progress.some((event) => event.message.startsWith("Building llama.cpp")),
  );

  const repeated = await installer.install({ tag: "b10250", backend: "cpu" });
  assert.equal(repeated.directory, installed.directory);
  assert.equal(executor.records.length, 6);
});

test("rejects a same-named branch when no exact tag ref exists", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-source-tag-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const executor = new FakeSourceExecutor(firstCommit, {
    missingExactTag: true,
  });
  const installer = new LlamaCppSourceInstaller({
    paths,
    commandExecutor: executor,
    platform: "linux",
    architecture: "x64",
    createId: () => "branch-only-operation",
  });

  await assert.rejects(
    installer.install({ tag: "b10250", backend: "cpu" }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("exact tag verification") &&
      error.hint?.includes("not a valid tag ref") === true,
  );
  assert.deepEqual(
    executor.records.map(({ command }) => command.arguments[0]),
    ["clone", "rev-parse", "rev-parse"],
  );
  assert.equal(
    await pathExists(
      join(paths.temporaryDirectory, "llama.cpp-source-branch-only-operation"),
    ),
    false,
  );
});

test("rejects a checkout whose exact tag resolves to another commit", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-source-tag-sha-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const executor = new FakeSourceExecutor(firstCommit, {
    tagCommitSha: secondCommit,
  });
  const installer = new LlamaCppSourceInstaller({
    paths,
    commandExecutor: executor,
    platform: "linux",
    architecture: "x64",
    createId: () => "mismatched-tag-operation",
  });

  await assert.rejects(
    installer.install({ tag: "b10250", backend: "cpu" }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes(secondCommit) &&
      error.message.includes(firstCommit),
  );
  assert.deepEqual(
    executor.records.map(({ command }) => command.arguments[0]),
    ["clone", "rev-parse", "rev-parse"],
  );
});

test("rejects unsupported tags before cloning and detects dialect only after tag verification", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-source-dialect-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const executor = new FakeSourceExecutor(firstCommit);
  const installer = new LlamaCppSourceInstaller({
    paths,
    commandExecutor: executor,
    platform: "linux",
    architecture: "x64",
    createId: () => "dialect-operation",
  });

  await assert.rejects(
    installer.install({ tag: "b3142", backend: "cpu" }),
    /b3143 or newer/u,
  );
  assert.equal(executor.records.length, 0);

  const invalidDialectExecutor = new FakeSourceExecutor(firstCommit, {
    invalidDialect: true,
  });
  const invalidDialectInstaller = new LlamaCppSourceInstaller({
    paths,
    commandExecutor: invalidDialectExecutor,
    platform: "linux",
    architecture: "x64",
    createId: () => "invalid-dialect-operation",
  });
  await assert.rejects(
    invalidDialectInstaller.install({ tag: "b3143", backend: "cpu" }),
    /Unsupported llama\.cpp source CMake dialect/u,
  );
  assert.deepEqual(
    invalidDialectExecutor.records.map(({ command }) => command.arguments[0]),
    ["clone", "rev-parse", "rev-parse"],
  );
});

test("reports build diagnostics and cleans staging, workspace, and lock", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-source-failure-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const store = new RuntimeInstallationStore(paths);
  const failingExecutor = new FakeSourceExecutor(firstCommit, {
    failBuild: true,
  });
  const installer = new LlamaCppSourceInstaller({
    paths,
    installationStore: store,
    commandExecutor: failingExecutor,
    platform: "linux",
    architecture: "x64",
    createId: () => "failed-operation",
  });

  await assert.rejects(
    installer.install({ tag: "b10250", backend: "cpu" }),
    (error: unknown) =>
      error instanceof AlriError &&
      /CMake build failed with exit code 2/u.test(error.message) &&
      error.hint?.includes("compiler exploded") === true,
  );

  assert.deepEqual(await store.list("llama.cpp"), []);
  assert.equal(
    await pathExists(
      join(paths.temporaryDirectory, "llama.cpp-source-failed-operation"),
    ),
    false,
  );
  assert.deepEqual(
    await readDirectoryNames(
      join(paths.runtimesDirectory, "llama.cpp", "b10250"),
    ),
    [],
  );

  const successfulExecutor = new FakeSourceExecutor(firstCommit);
  const retry = new LlamaCppSourceInstaller({
    paths,
    installationStore: store,
    commandExecutor: successfulExecutor,
    platform: "linux",
    architecture: "x64",
    createId: () => "retry-operation",
  });
  assert.equal(
    (await retry.install({ tag: "b10250", backend: "cpu" })).manifest.version,
    "b10250",
  );
});

test("propagates cancellation and removes a partially configured build", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-source-abort-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const controller = new AbortController();
  const cancellation = new Error("cancel source build");
  const executor = new FakeSourceExecutor(firstCommit, {
    beforeConfigure: () => controller.abort(cancellation),
  });
  const installer = new LlamaCppSourceInstaller({
    paths,
    commandExecutor: executor,
    platform: "linux",
    architecture: "x64",
    createId: () => "aborted-operation",
  });

  await assert.rejects(
    installer.install({
      tag: "b10250",
      backend: "cpu",
      signal: controller.signal,
    }),
    (error: unknown) => error === cancellation,
  );
  assert.equal(
    await pathExists(
      join(paths.temporaryDirectory, "llama.cpp-source-aborted-operation"),
    ),
    false,
  );
  assert.deepEqual(
    await readDirectoryNames(
      join(paths.runtimesDirectory, "llama.cpp", "b10250"),
    ),
    [],
  );
});

test("restores an existing installation when activation selection fails", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-source-rollback-"));
  const paths = resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } });
  const store = new RuntimeInstallationStore(paths);
  const originalInstaller = new LlamaCppSourceInstaller({
    paths,
    installationStore: store,
    commandExecutor: new FakeSourceExecutor(firstCommit),
    platform: "linux",
    architecture: "x64",
    createId: () => "original-operation",
    now: () => new Date("2026-08-04T00:00:00.000Z"),
  });
  const original = await originalInstaller.install({
    tag: "b10250",
    backend: "cpu",
  });
  const originalManifest = await readFile(
    join(original.directory, "manifest.json"),
    "utf8",
  );
  const failingStore = {
    getInstallationDirectory: (target: RuntimeInstallTarget) =>
      store.getInstallationDirectory(target),
    readInstallation: (directory: string) => store.readInstallation(directory),
    select: async (_installation: InstalledRuntime) => {
      throw new Error("selection failed deliberately");
    },
  };
  const replacementInstaller = new LlamaCppSourceInstaller({
    paths,
    installationStore: failingStore,
    commandExecutor: new FakeSourceExecutor(secondCommit),
    platform: "linux",
    architecture: "x64",
    createId: () => "replacement-operation",
    now: () => new Date("2026-08-05T00:00:00.000Z"),
  });

  await assert.rejects(
    replacementInstaller.install({
      tag: "b10250",
      backend: "cpu",
      reinstall: true,
    }),
    /selection failed deliberately/u,
  );

  assert.equal(
    await readFile(join(original.directory, "manifest.json"), "utf8"),
    originalManifest,
  );
  const restoredProvenance = JSON.parse(
    await readFile(join(original.directory, "source.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(restoredProvenance.commitSha, firstCommit);
  const siblings = await readDirectoryNames(dirname(original.directory));
  assert.ok(!siblings.some((name) => name.includes("staging")));
  assert.ok(!siblings.some((name) => name.includes("backup")));
  assert.ok(!siblings.some((name) => name.includes("install.lock")));
});

interface FakeSourceExecutorOptions {
  readonly failBuild?: boolean;
  readonly invalidDialect?: boolean;
  readonly missingExactTag?: boolean;
  readonly tagCommitSha?: string;
  readonly beforeConfigure?: () => void;
}

interface CommandRecord {
  readonly command: CommandSpec;
  readonly options: LlamaCppCommandRunOptions | undefined;
}

class FakeSourceExecutor {
  public readonly records: CommandRecord[] = [];

  public constructor(
    private readonly commitSha: string,
    private readonly behavior: FakeSourceExecutorOptions = {},
  ) {}

  public async run(
    command: CommandSpec,
    options?: LlamaCppCommandRunOptions,
  ): Promise<CommandResult> {
    this.records.push({ command, options });
    options?.signal?.throwIfAborted();
    const firstArgument = command.arguments[0];
    if (firstArgument === "clone") {
      const destination = command.arguments.at(-1);
      assert.ok(destination);
      if (this.behavior.invalidDialect === true) {
        await mkdir(destination, { recursive: true });
        await writeFile(join(destination, "CMakeLists.txt"), "project(llama)\n");
      } else {
        await writeModernToolsDialect(destination);
      }
      return success("clone complete\n");
    }
    if (firstArgument === "rev-parse") {
      if (command.arguments.includes("--verify")) {
        if (this.behavior.missingExactTag === true) {
          return {
            exitCode: 128,
            signal: null,
            stdout: "",
            stderr: "fatal: not a valid tag ref\n",
          };
        }
        return success(`${this.behavior.tagCommitSha ?? this.commitSha}\n`);
      }
      return success(`${this.commitSha}\n`);
    }
    if (firstArgument === "-S") {
      this.behavior.beforeConfigure?.();
      options?.signal?.throwIfAborted();
      const buildDirectory = argumentAfter(command.arguments, "-B");
      await mkdir(buildDirectory, { recursive: true });
      return success("configured\n");
    }
    if (firstArgument === "--build") {
      if (this.behavior.failBuild === true) {
        return {
          exitCode: 2,
          signal: null,
          stdout: "",
          stderr: "compiler exploded\n",
        };
      }
      const buildDirectory = command.arguments[1];
      assert.ok(buildDirectory);
      const binaryDirectory = join(buildDirectory, "bin");
      await mkdir(binaryDirectory, { recursive: true });
      await writeFile(join(binaryDirectory, "llama-server"), "server", {
        mode: 0o600,
      });
      await writeFile(join(binaryDirectory, "llama-cli"), "cli", {
        mode: 0o600,
      });
      await writeFile(join(binaryDirectory, "libggml.so"), "library");
      return success("built\n");
    }
    if (firstArgument === "--version") {
      return success(`version b10250 (${this.commitSha})\n`);
    }
    throw new Error(`Unexpected command: ${command.arguments.join(" ")}`);
  }
}

async function writeModernToolsDialect(sourceDirectory: string): Promise<void> {
  await writeFixtureFile(
    join(sourceDirectory, "CMakeLists.txt"),
    [
      "LLAMA_BUILD_COMMON",
      "LLAMA_BUILD_EXAMPLES",
      "LLAMA_BUILD_SERVER",
      "LLAMA_BUILD_TESTS",
      "LLAMA_BUILD_TOOLS",
    ]
      .map((name) => `option(${name} \"fixture\" OFF)`)
      .join("\n"),
  );
  await writeFixtureFile(
    join(sourceDirectory, "ggml", "CMakeLists.txt"),
    [
      "GGML_NATIVE",
      "GGML_CUDA",
      "GGML_HIP",
      "GGML_METAL",
      "GGML_OPENCL",
      "GGML_OPENVINO",
      "GGML_SYCL",
      "GGML_SYCL_F16",
      "GGML_VULKAN",
    ]
      .map((name) => `option(${name} \"fixture\" OFF)`)
      .join("\n"),
  );
  for (const target of [
    { directory: "main", name: "llama-cli" },
    { directory: "server", name: "llama-server" },
    { directory: "llama-bench", name: "llama-bench" },
    { directory: "quantize", name: "llama-quantize" },
  ]) {
    await writeFixtureFile(
      join(sourceDirectory, "tools", target.directory, "CMakeLists.txt"),
      `set(TARGET ${target.name})`,
    );
  }
}

async function writeFixtureFile(filePath: string, contents: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${contents}\n`, "utf8");
}

function argumentAfter(arguments_: readonly string[], name: string): string {
  const index = arguments_.indexOf(name);
  const value = arguments_[index + 1];
  assert.ok(index >= 0 && value !== undefined);
  return value;
}

function success(stdout: string): CommandResult {
  return { exitCode: 0, signal: null, stdout, stderr: "" };
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return false;
    }
    throw error;
  }
}

async function readDirectoryNames(directory: string): Promise<readonly string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return [];
    }
    throw error;
  }
}
