import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import type { RuntimeInstallManifest } from "../src/domain/installation.js";
import { LlamaCppForegroundServer } from "../src/application/foregroundServer.js";
import type { HealthProbeOptions } from "../src/infrastructure/http/healthProbe.js";
import { LlamaCppServerIdentityVerifier } from "../src/infrastructure/http/serverIdentityVerifier.js";
import {
  ForegroundProcess,
  type ForegroundChildProcess,
  type ForegroundProcessExit,
  type ForegroundSpawnOptions,
  type ProcessSignalSource,
} from "../src/infrastructure/process/foregroundProcess.js";
import {
  createDescendantProcessFixture,
  waitForProcessToStop,
} from "./processTreeTestSupport.js";

test("spawns without a shell, inherits foreground stdio, and returns child exit", async () => {
  const childEvents = new EventEmitter();
  const parentSignals = new EventEmitter();
  const deliveredSignals: NodeJS.Signals[] = [];
  let spawnedExecutable = "";
  let spawnedArguments: readonly string[] = [];
  let spawnedOptions: ForegroundSpawnOptions | undefined;
  const child = Object.assign(childEvents, {
    kill: (signal: NodeJS.Signals = "SIGTERM") => {
      deliveredSignals.push(signal);
      return true;
    },
  }) as unknown as ForegroundChildProcess;
  const foreground = new ForegroundProcess({
    environment: { EXISTING: "yes" },
    signalSource: parentSignals as unknown as ProcessSignalSource,
    spawnProcess: (executablePath, arguments_, options) => {
      spawnedExecutable = executablePath;
      spawnedArguments = arguments_;
      spawnedOptions = options;
      return child;
    },
  });

  const handle = foreground.start({
    executablePath: "/runtime/llama",
    arguments: ["serve", "--port", "8080"],
    workingDirectory: "/runtime",
    environment: { EXTRA: "value" },
  });

  assert.equal(spawnedExecutable, "/runtime/llama");
  assert.deepEqual(spawnedArguments, ["serve", "--port", "8080"]);
  assert.ok(spawnedOptions);
  assert.equal(spawnedOptions.shell, false);
  assert.equal(spawnedOptions.stdio, "inherit");
  assert.equal(spawnedOptions.detached, true);
  assert.equal(spawnedOptions.cwd, "/runtime");
  assert.equal(spawnedOptions.env.EXISTING, "yes");
  assert.equal(spawnedOptions.env.EXTRA, "value");

  parentSignals.emit("SIGINT");
  parentSignals.emit("SIGINT");
  parentSignals.emit("SIGTERM");
  assert.deepEqual(deliveredSignals, ["SIGINT", "SIGKILL"]);

  childEvents.emit("exit", 7, null);
  assert.deepEqual(await handle.exit, {
    exitCode: 7,
    signal: null,
    forwardedSignal: "SIGINT",
  });
  assert.equal(parentSignals.listenerCount("SIGINT"), 0);
  assert.equal(parentSignals.listenerCount("SIGTERM"), 0);
});

test("preflights the port, reports readiness, then returns the server exit", async () => {
  const operations: string[] = [];
  let resolveExit: (result: ForegroundProcessExit) => void = () => undefined;
  const exit = new Promise<ForegroundProcessExit>((resolvePromise) => {
    resolveExit = resolvePromise;
  });
  let readyAlias = "";
  let healthOptions: HealthProbeOptions | undefined;
  const server = new LlamaCppForegroundServer({
    endpointLeaseProvider: noOpEndpointLeaseProvider,
    identityVerifier: noOpIdentityVerifier,
    portAvailabilityProbe: {
      assertAvailable: async (host, port) => {
        operations.push(`preflight:${host}:${port}`);
      },
    },
    foregroundProcess: {
      start: (command) => {
        operations.push(`spawn:${command.arguments[0] ?? ""}`);
        return { exit, terminate: () => true };
      },
    },
    healthProbe: {
      waitForReady: async (endpoint, options) => {
        operations.push(`health:${String(endpoint)}`);
        healthOptions = options;
        return {
          endpoint: String(endpoint),
          attempts: 2,
          elapsedMilliseconds: 25,
        };
      },
    },
    afterReady: async () => undefined,
  });

  const resultPromise = server.run({
    manifest: createManifest(),
    installationDirectory: "/runtime",
    modelPath: "/models/tiny.gguf",
    onReady: (ready) => {
      readyAlias = ready.alias;
      operations.push("ready");
      resolveExit({ exitCode: 4, signal: null });
    },
  });
  const result = await resultPromise;

  assert.deepEqual(operations, [
    "preflight:127.0.0.1:8080",
    "spawn:serve",
    "health:http://127.0.0.1:8080/health",
    "ready",
  ]);
  assert.equal(readyAlias, "tiny");
  assert.equal(healthOptions?.earlyExit, exit);
  assert.deepEqual(result, { exitCode: 4, signal: null });
});

test("does not announce a pre-existing server when the owned child exits", async () => {
  let resolveExit: (result: ForegroundProcessExit) => void = () => undefined;
  const exit = new Promise<ForegroundProcessExit>((resolvePromise) => {
    resolveExit = resolvePromise;
  });
  let readyCalled = false;
  let terminateCount = 0;
  const server = new LlamaCppForegroundServer({
    endpointLeaseProvider: noOpEndpointLeaseProvider,
    identityVerifier: noOpIdentityVerifier,
    portAvailabilityProbe: { assertAvailable: async () => undefined },
    foregroundProcess: {
      start: () => ({
        exit,
        terminate: () => {
          terminateCount += 1;
          return true;
        },
      }),
    },
    healthProbe: {
      waitForReady: async (endpoint) => ({
        endpoint: String(endpoint),
        attempts: 1,
        elapsedMilliseconds: 0,
      }),
    },
    afterReady: async () => {
      resolveExit({ exitCode: 1, signal: null });
      await Promise.resolve();
    },
  });

  await assert.rejects(
    server.run({
      manifest: createManifest(),
      installationDirectory: "/runtime",
      modelPath: "/models/tiny.gguf",
      onReady: () => {
        readyCalled = true;
      },
    }),
    /exited with exit code 1/u,
  );
  assert.equal(readyCalled, false);
  assert.equal(terminateCount, 1);
});

test("does not spawn when the requested port is unavailable", async () => {
  let spawnCount = 0;
  const server = new LlamaCppForegroundServer({
    endpointLeaseProvider: noOpEndpointLeaseProvider,
    identityVerifier: noOpIdentityVerifier,
    portAvailabilityProbe: {
      assertAvailable: async () => {
        throw new Error("occupied");
      },
    },
    foregroundProcess: {
      start: () => {
        spawnCount += 1;
        throw new Error("must not spawn");
      },
    },
  });

  await assert.rejects(
    server.run({
      manifest: createManifest(),
      installationDirectory: "/runtime",
      modelPath: "/models/tiny.gguf",
    }),
    /occupied/u,
  );
  assert.equal(spawnCount, 0);
});

test(
  "escalates termination for the whole POSIX foreground process group",
  { skip: process.platform === "win32" },
  async () => {
    const fixture = await createDescendantProcessFixture();
    try {
      const foreground = new ForegroundProcess({
        terminationGraceMilliseconds: 50,
      });
      const handle = foreground.start(fixture.command);
      const { descendantProcessId } = await fixture.readProcessIds();

      assert.equal(handle.terminate("SIGTERM"), true);
      assert.deepEqual(await handle.exit, {
        exitCode: null,
        signal: "SIGKILL",
      });
      await waitForProcessToStop(descendantProcessId);
    } finally {
      await fixture.dispose();
    }
  },
);

test("rejects foreign health before a child exits 50ms later", async () => {
  const operations: string[] = [];
  let readyCalled = false;
  let resolveExit: (result: ForegroundProcessExit) => void = () => undefined;
  const exit = new Promise<ForegroundProcessExit>((resolvePromise) => {
    resolveExit = resolvePromise;
  });
  const identityVerifier = new LlamaCppServerIdentityVerifier({
    fetch: async (endpoint) => {
      operations.push(`identity:${endpoint}`);
      return {
        status: 200,
        json: async () => ({
          object: "list",
          data: [
            { id: "foreign", object: "model", owned_by: "llamacpp" },
          ],
        }),
      };
    },
  });
  const server = new LlamaCppForegroundServer({
    endpointLeaseProvider: {
      acquire: async () => {
        operations.push("lease");
        return {
          release: async () => {
            operations.push("release");
          },
        };
      },
    },
    portAvailabilityProbe: {
      assertAvailable: async () => {
        operations.push("preflight");
      },
    },
    foregroundProcess: {
      start: () => {
        operations.push("spawn");
        setTimeout(() => {
          operations.push("exit");
          resolveExit({ exitCode: 1, signal: null });
        }, 50);
        return {
          exit,
          terminate: () => {
            operations.push("terminate");
            return true;
          },
        };
      },
    },
    healthProbe: {
      waitForReady: async (endpoint) => {
        operations.push("health");
        return {
          endpoint: String(endpoint),
          attempts: 1,
          elapsedMilliseconds: 0,
        };
      },
    },
    identityVerifier,
  });

  await assert.rejects(
    server.run({
      manifest: createManifest(),
      installationDirectory: "/runtime",
      modelPath: "/models/owned.gguf",
      onReady: () => {
        readyCalled = true;
      },
    }),
    /identity verification failed/u,
  );
  assert.equal(readyCalled, false);
  assert.deepEqual(operations, [
    "lease",
    "preflight",
    "spawn",
    "health",
    "identity:http://127.0.0.1:8080/v1/models",
    "terminate",
    "exit",
    "release",
  ]);
});

test("preserves a launch failure when endpoint lease release also fails", async () => {
  const launchError = new Error("preflight failed");
  const server = new LlamaCppForegroundServer({
    endpointLeaseProvider: {
      acquire: async () => ({
        release: async () => {
          throw new Error("release failed");
        },
      }),
    },
    identityVerifier: noOpIdentityVerifier,
    portAvailabilityProbe: {
      assertAvailable: async () => {
        throw launchError;
      },
    },
  });

  await assert.rejects(
    server.run({
      manifest: createManifest(),
      installationDirectory: "/runtime",
      modelPath: "/models/owned.gguf",
    }),
    (error: unknown) => error === launchError,
  );
});

const noOpEndpointLeaseProvider = {
  acquire: async () => ({ release: async () => undefined }),
};

const noOpIdentityVerifier = {
  verify: async () => undefined,
};

function createManifest(): RuntimeInstallManifest {
  return {
    schemaVersion: 1,
    installId: "llama.cpp@b10000/test",
    runtime: "llama.cpp",
    version: "b10000",
    backend: "cpu",
    platform: process.platform,
    architecture: process.arch,
    executables: { llama: "files/llama" },
    capabilities: ["llama"],
    assets: [],
    installedAt: "2026-08-04T00:00:00.000Z",
    alriVersion: "0.1.0",
  };
}
