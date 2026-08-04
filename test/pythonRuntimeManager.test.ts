import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import {
  PythonRuntimeManager,
  type PythonRuntimeManagerInstaller,
  type PythonRuntimeManagerInstallerRequest,
  type PythonRuntimeManagerRegistrations,
} from "../src/application/pythonRuntimeManager.js";
import { AlriError } from "../src/domain/errors.js";
import type { PythonRuntimeInstallResult } from "../src/runtime/python/pythonRuntimeTypes.js";
import { sglangRuntimeDefinition } from "../src/runtime/sglang/sglangRuntimeDefinition.js";
import { vllmRuntimeDefinition } from "../src/runtime/vllm/vllmRuntimeDefinition.js";
import { resolveAppPaths } from "../src/infrastructure/appPaths.js";
import { JsonFileStore } from "../src/infrastructure/jsonFileStore.js";
import { RuntimeInstallationStore } from "../src/infrastructure/runtimeInstallationStore.js";

class FakePythonRuntimeInstaller implements PythonRuntimeManagerInstaller {
  public readonly requests: PythonRuntimeManagerInstallerRequest[] = [];
  public reused = false;
  public corruptInstallationDirectory = false;
  public failure: unknown;

  public constructor(
    private readonly definition:
      | typeof sglangRuntimeDefinition
      | typeof vllmRuntimeDefinition,
    private readonly architecture: NodeJS.Architecture,
  ) {}

  public async install(
    request: PythonRuntimeManagerInstallerRequest,
  ): Promise<PythonRuntimeInstallResult> {
    this.requests.push(request);
    if (this.failure !== undefined) {
      throw this.failure;
    }
    const packageVersion =
      request.packageVersion ?? this.definition.defaultPackageVersion;
    const virtualEnvironmentDirectory = join(
      request.installationDirectory,
      "venv",
    );
    const pythonExecutableRelativePath = join("venv", "bin", "python");
    const serverExecutableRelativePath = join(
      "venv",
      "bin",
      this.definition.serverEntryPoint.executableName,
    );
    return {
      installationDirectory: this.corruptInstallationDirectory
        ? "/outside/alri"
        : request.installationDirectory,
      virtualEnvironmentDirectory,
      pythonExecutablePath: join(
        request.installationDirectory,
        pythonExecutableRelativePath,
      ),
      serverExecutablePath: join(
        request.installationDirectory,
        serverExecutableRelativePath,
      ),
      reused: this.reused,
      manifestMetadata: {
        schemaVersion: 1,
        runtime: this.definition.runtime,
        runtimeVersion: packageVersion,
        package: {
          name: this.definition.packageName,
          version: packageVersion,
          sourceUrl: `${this.definition.packageProjectUrl}${packageVersion}/`,
          cudaVariant: this.definition.cudaWheelVariant,
        },
        platform: "linux",
        architecture: this.architecture,
        backend: "cuda",
        python: {
          implementation: "CPython",
          version: "3.12.8",
          executableRelativePath: pythonExecutableRelativePath,
        },
        accelerator: {
          vendor: "nvidia",
          driverVersion: "580.65",
          driverSupportedCudaVersion: "13.0",
          devices: [
            { name: "NVIDIA H100 80GB HBM3", computeCapability: "9.0" },
          ],
        },
        virtualEnvironmentRelativePath: "venv",
        serverEntryPoint: {
          kind: this.definition.serverEntryPoint.kind,
          executableRelativePath: serverExecutableRelativePath,
          leadingArguments: [
            ...this.definition.serverEntryPoint.leadingArguments,
          ],
        },
        capabilities: [...this.definition.capabilities],
      },
    };
  }
}

test("publishes a default SGLang install in the exact managed target", async (context) => {
  const fixture = await createFixture(context);
  const controller = new AbortController();
  const lockPaths: string[] = [];
  const manager = new PythonRuntimeManager({
    installationStore: fixture.store,
    registrations: fixture.registrations,
    platform: "linux",
    architecture: "x64",
    now: () => new Date("2026-08-04T01:02:03.000Z"),
    acquireInstallLock: async (lockPath) => {
      lockPaths.push(lockPath);
      return { async release(): Promise<void> {} };
    },
  });

  const installed = await manager.install({
    runtime: "sglang",
    pythonExecutablePath: "/usr/bin/python3",
    signal: controller.signal,
  });

  const expectedDirectory = fixture.store.getInstallationDirectory({
    runtime: "sglang",
    version: "0.5.16",
    backend: "cuda",
    variant: "cu130",
    platform: "linux",
    architecture: "x64",
  });
  assert.equal(installed.directory, expectedDirectory);
  assert.equal(installed.reused, false);
  assert.deepEqual(fixture.sglangInstaller.requests, [
    {
      installationDirectory: expectedDirectory,
      packageVersion: "0.5.16",
      pythonExecutablePath: "/usr/bin/python3",
      signal: controller.signal,
    },
  ]);
  assert.deepEqual(lockPaths, [
    join(
      expectedDirectory,
      "..",
      "..",
      "..",
      ".python-runtime-manager.lock",
    ),
  ]);

  const metadata = JSON.parse(
    await readFile(join(expectedDirectory, "python-runtime.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(metadata.runtime, "sglang");
  assert.equal(metadata.runtimeVersion, "0.5.16");

  assert.deepEqual(installed.manifest.executables, {
    python: "venv/bin/python",
    server: "venv/bin/python",
  });
  assert.deepEqual(
    installed.manifest.capabilities,
    sglangRuntimeDefinition.capabilities,
  );
  assert.deepEqual(installed.manifest.assets, []);
  assert.equal(installed.manifest.backend, "cuda");
  assert.equal(installed.manifest.variant, "cu130");
  assert.equal(installed.manifest.installedAt, "2026-08-04T01:02:03.000Z");
  assert.equal(
    (await fixture.store.getSelected("sglang"))?.directory,
    expectedDirectory,
  );
});

test("uses an exact vLLM version and publishes its console script", async (context) => {
  const fixture = await createFixture(context, "arm64");
  const manager = new PythonRuntimeManager({
    installationStore: fixture.store,
    registrations: fixture.registrations,
    platform: "linux",
    architecture: "arm64",
  });

  const installed = await manager.install({
    runtime: "vllm",
    packageVersion: "0.25.1",
    reinstall: true,
  });

  assert.equal(
    installed.directory,
    fixture.store.getInstallationDirectory({
      runtime: "vllm",
      version: "0.25.1",
      backend: "cuda",
      variant: "cu129",
      platform: "linux",
      architecture: "arm64",
    }),
  );
  assert.equal(fixture.vllmInstaller.requests[0]?.reinstall, true);
  assert.deepEqual(installed.manifest.executables, {
    python: "venv/bin/python",
    server: "venv/bin/vllm",
  });
  assert.deepEqual(installed.manifest.capabilities, [
    "server",
    "openai-compatible-api",
  ]);
  assert.deepEqual(installed.manifest.assets, []);
});

test("reuses a published install unless reinstall is explicitly requested", async (context) => {
  const fixture = await createFixture(context);
  let nowCall = 0;
  const manager = new PythonRuntimeManager({
    installationStore: fixture.store,
    registrations: fixture.registrations,
    platform: "linux",
    architecture: "x64",
    now: () =>
      new Date(`2026-08-04T00:00:0${String(nowCall++)}.000Z`),
  });

  const first = await manager.install({ runtime: "sglang" });
  fixture.sglangInstaller.reused = true;
  const reused = await manager.install({ runtime: "sglang" });
  fixture.sglangInstaller.reused = false;
  const reinstalled = await manager.install({
    runtime: "sglang",
    reinstall: true,
  });

  assert.equal(fixture.sglangInstaller.requests.length, 3);
  assert.equal(reused.reused, true);
  assert.equal(reused.manifest.installedAt, first.manifest.installedAt);
  assert.equal(reinstalled.reused, false);
  assert.notEqual(
    reinstalled.manifest.installedAt,
    first.manifest.installedAt,
  );
});

test("verifies a published environment before selecting it again", async (context) => {
  const fixture = await createFixture(context);
  let selectionCalls = 0;
  const installationStore = {
    getInstallationDirectory: (target: Parameters<
      RuntimeInstallationStore["getInstallationDirectory"]
    >[0]) => fixture.store.getInstallationDirectory(target),
    readInstallation: (directory: string) =>
      fixture.store.readInstallation(directory),
    select: async (
      installation: Parameters<RuntimeInstallationStore["select"]>[0],
    ): Promise<void> => {
      selectionCalls += 1;
      await fixture.store.select(installation);
    },
  };
  const manager = new PythonRuntimeManager({
    installationStore,
    registrations: fixture.registrations,
    platform: "linux",
    architecture: "x64",
  });
  await manager.install({ runtime: "sglang" });
  const verificationFailure = new AlriError(
    "The existing SGLang environment is incomplete.",
    { code: "stateInvalid" },
  );
  fixture.sglangInstaller.failure = verificationFailure;

  await assert.rejects(
    manager.install({ runtime: "sglang" }),
    (error: unknown) => error === verificationFailure,
  );
  assert.equal(fixture.sglangInstaller.requests.length, 2);
  assert.equal(selectionCalls, 1);
});

test("preserves a metadata write failure and does not publish a common manifest", async (context) => {
  const fixture = await createFixture(context);
  const metadataFailure = new Error("metadata disk failure");
  const manager = new PythonRuntimeManager({
    installationStore: fixture.store,
    registrations: fixture.registrations,
    platform: "linux",
    architecture: "x64",
    writeJsonFile: async (filePath, value) => {
      if (basename(filePath) === "python-runtime.json") {
        throw metadataFailure;
      }
      await new JsonFileStore<unknown>(filePath).write(value);
    },
  });

  await assert.rejects(
    manager.install({ runtime: "sglang" }),
    (error: unknown) => error === metadataFailure,
  );
  const installationDirectory =
    fixture.store.getInstallationDirectory({
      runtime: "sglang",
      version: "0.5.16",
      backend: "cuda",
      variant: "cu130",
      platform: "linux",
      architecture: "x64",
    });
  await assert.rejects(access(join(installationDirectory, "manifest.json")));
  assert.equal(await fixture.store.getSelected("sglang"), undefined);
});

test("preserves selection failures after leaving a valid recoverable install", async (context) => {
  const fixture = await createFixture(context);
  const selectionFailure = new Error("selection disk failure");
  const manager = new PythonRuntimeManager({
    installationStore: {
      getInstallationDirectory: (target) =>
        fixture.store.getInstallationDirectory(target),
      readInstallation: (directory) =>
        fixture.store.readInstallation(directory),
      select: async () => {
        throw selectionFailure;
      },
    },
    registrations: fixture.registrations,
    platform: "linux",
    architecture: "x64",
  });

  await assert.rejects(
    manager.install({ runtime: "vllm" }),
    (error: unknown) => error === selectionFailure,
  );
  const installationDirectory =
    fixture.store.getInstallationDirectory({
      runtime: "vllm",
      version: "0.26.0",
      backend: "cuda",
      variant: "cu129",
      platform: "linux",
      architecture: "x64",
    });
  assert.equal(
    (await fixture.store.readInstallation(installationDirectory))?.manifest
      .runtime,
    "vllm",
  );
});

test("retains the primary failure when manager lock release also fails", async (context) => {
  const fixture = await createFixture(context);
  const metadataFailure = new Error("metadata failure");
  const releaseFailure = new Error("release failure");
  const manager = new PythonRuntimeManager({
    installationStore: fixture.store,
    registrations: fixture.registrations,
    platform: "linux",
    architecture: "x64",
    acquireInstallLock: async () => ({
      async release(): Promise<void> {
        throw releaseFailure;
      },
    }),
    writeJsonFile: async () => {
      throw metadataFailure;
    },
  });

  await assert.rejects(
    manager.install({ runtime: "sglang" }),
    (error: unknown) => {
      if (!(error instanceof AlriError) || error.code !== "stateInvalid") {
        return false;
      }
      const cause = error.cause;
      return (
        cause instanceof AggregateError &&
        cause.errors[0] === metadataFailure &&
        cause.errors[1] === releaseFailure
      );
    },
  );
});

test("rejects an invalid installation clock before publishing metadata", async (context) => {
  const fixture = await createFixture(context);
  const writtenPaths: string[] = [];
  const manager = new PythonRuntimeManager({
    installationStore: fixture.store,
    registrations: fixture.registrations,
    platform: "linux",
    architecture: "x64",
    now: () => new Date(Number.NaN),
    writeJsonFile: async (filePath) => {
      writtenPaths.push(filePath);
    },
  });

  await assert.rejects(
    manager.install({ runtime: "vllm" }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "stateInvalid" &&
      /valid installation time/u.test(error.message),
  );
  assert.deepEqual(writtenPaths, []);
});

test("reports a missing runtime registration as ALRI state", async (context) => {
  const fixture = await createFixture(context);
  const incompleteRegistrations = {
    sglang: fixture.registrations.sglang,
  } as unknown as PythonRuntimeManagerRegistrations;
  const manager = new PythonRuntimeManager({
    installationStore: fixture.store,
    registrations: incompleteRegistrations,
    platform: "linux",
    architecture: "x64",
  });

  await assert.rejects(
    manager.install({ runtime: "vllm" }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "stateInvalid" &&
      /No Python runtime installer is registered/u.test(error.message),
  );
  assert.equal(fixture.vllmInstaller.requests.length, 0);
});

test("refuses to publish a raw result outside the managed target", async (context) => {
  const fixture = await createFixture(context);
  fixture.sglangInstaller.corruptInstallationDirectory = true;
  const manager = new PythonRuntimeManager({
    installationStore: fixture.store,
    registrations: fixture.registrations,
    platform: "linux",
    architecture: "x64",
  });

  await assert.rejects(
    manager.install({ runtime: "sglang" }),
    /outside the requested managed target/u,
  );
  const installationDirectory =
    fixture.store.getInstallationDirectory({
      runtime: "sglang",
      version: "0.5.16",
      backend: "cuda",
      variant: "cu130",
      platform: "linux",
      architecture: "x64",
    });
  await assert.rejects(access(join(installationDirectory, "manifest.json")));
});

async function createFixture(
  context: test.TestContext,
  architecture: NodeJS.Architecture = "x64",
): Promise<{
  readonly store: RuntimeInstallationStore;
  readonly sglangInstaller: FakePythonRuntimeInstaller;
  readonly vllmInstaller: FakePythonRuntimeInstaller;
  readonly registrations: PythonRuntimeManagerRegistrations;
}> {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-python-manager-"));
  context.after(async () => {
    await rm(rootDirectory, { recursive: true, force: true });
  });
  const store = new RuntimeInstallationStore(
    resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } }),
  );
  const sglangInstaller = new FakePythonRuntimeInstaller(
    sglangRuntimeDefinition,
    architecture,
  );
  const vllmInstaller = new FakePythonRuntimeInstaller(
    vllmRuntimeDefinition,
    architecture,
  );
  return {
    store,
    sglangInstaller,
    vllmInstaller,
    registrations: {
      sglang: {
        definition: sglangRuntimeDefinition,
        installer: sglangInstaller,
      },
      vllm: {
        definition: vllmRuntimeDefinition,
        installer: vllmInstaller,
      },
    },
  };
}
