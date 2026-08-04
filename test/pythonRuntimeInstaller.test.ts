import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import type { CommandResult, CommandSpec } from "../src/domain/process.js";
import { assertCompatibleNvidiaEnvironment } from "../src/runtime/python/pythonRuntimeCompatibility.js";
import { createPythonRuntimeInstallPlan } from "../src/runtime/python/pythonRuntimeInstallPlan.js";
import { PythonRuntimeInstaller } from "../src/runtime/python/pythonRuntimeInstaller.js";
import type {
  PythonRuntimeCommandExecutor,
  PythonRuntimeCommandRunOptions,
  PythonRuntimeFileSystem,
  ShellFreeCommandSpec,
} from "../src/runtime/python/pythonRuntimeTypes.js";
import { sglangRuntimeDefinition } from "../src/runtime/sglang/sglangRuntimeDefinition.js";
import { vllmRuntimeDefinition } from "../src/runtime/vllm/vllmRuntimeDefinition.js";

class FakeCommandExecutor implements PythonRuntimeCommandExecutor {
  public readonly commands: CommandSpec[] = [];
  public readonly runOptions: Array<
    PythonRuntimeCommandRunOptions | undefined
  > = [];
  public failNvidia = false;
  public failPackageInstall = false;
  public failAliasVerification = false;
  public serverExecutableValid = true;
  public installedPrefixOverride: string | undefined;
  public forcedError:
    | ((command: CommandSpec) => unknown | undefined)
    | undefined;
  public packageInstallStarted: (() => void) | undefined;
  public packageInstallGate: Promise<void> | undefined;
  public virtualEnvironmentCreated: ((path: string) => void) | undefined;
  public resolveEnvironmentPrefix: ((path: string) => Promise<string>) | undefined;
  public installedConsoleScriptShebang: string | undefined;

  public constructor(private readonly installedVersion: string) {}

  public async run(
    command: CommandSpec,
    options?: PythonRuntimeCommandRunOptions,
  ): Promise<CommandResult> {
    this.commands.push(command);
    this.runOptions.push(options);
    const forcedError = this.forcedError?.(command);
    if (forcedError !== undefined) {
      throw forcedError;
    }
    if (command.executablePath === "nvidia-smi") {
      if (this.failNvidia) {
        throw new Error("spawn nvidia-smi ENOENT");
      }
      return command.arguments.length === 0
        ? success(
            "NVIDIA-SMI 580.65 Driver Version: 580.65 CUDA Version: 13.0",
          )
        : success("NVIDIA H100 80GB HBM3, 580.65, 9.0\n");
    }

    if (
      command.arguments[0] === "-I" &&
      ["/usr/bin/python3", "python3"].includes(command.executablePath)
    ) {
      return success(
        JSON.stringify({
          executable: "/usr/bin/python3",
          implementation: "CPython",
          version: "3.12.8",
          versionInfo: [3, 12, 8],
          platform: "linux",
          hasVenv: true,
          hasEnsurepip: true,
          libcName: "glibc",
          libcVersion: "2.39",
        }),
      );
    }

    if (command.arguments[0] === "-m" && command.arguments[1] === "venv") {
      const virtualEnvironmentDirectory = command.arguments[2];
      if (virtualEnvironmentDirectory === undefined) {
        throw new Error("Missing virtual environment directory");
      }
      this.virtualEnvironmentCreated?.(virtualEnvironmentDirectory);
      return success();
    }

    if (command.arguments[0] === "-m" && command.arguments[1] === "pip") {
      this.installedConsoleScriptShebang = `#!${command.executablePath}`;
      this.packageInstallStarted?.();
      await this.packageInstallGate;
      return this.failPackageInstall
        ? failure("No matching distribution found")
        : success();
    }

    if (command.arguments[0] === "-I") {
      if (
        this.failAliasVerification &&
        command.executablePath.endsWith("/venv/bin/python")
      ) {
        return failure("alias verification failed");
      }
      const requestedEnvironment = dirname(dirname(command.executablePath));
      const environmentPrefix =
        (await this.resolveEnvironmentPrefix?.(requestedEnvironment)) ??
        requestedEnvironment;
      return success(
        JSON.stringify({
          distributionVersion: this.installedVersion,
          moduleAvailable: true,
          implementation: "CPython",
          pythonVersion: "3.12.8",
          versionInfo: [3, 12, 8],
          prefix: this.installedPrefixOverride ?? environmentPrefix,
          basePrefix: "/usr",
        }),
      );
    }

    throw new Error(`Unexpected command: ${command.executablePath}`);
  }
}

class MaterializingFakeCommandExecutor implements PythonRuntimeCommandExecutor {
  public async run(command: CommandSpec): Promise<CommandResult> {
    if (command.executablePath === "nvidia-smi") {
      return command.arguments.length === 0
        ? success(
            "NVIDIA-SMI 580.65 Driver Version: 580.65 CUDA Version: 13.0",
          )
        : success("NVIDIA H100 80GB HBM3, 580.65, 9.0\n");
    }
    if (
      command.executablePath === "/usr/bin/python3" &&
      command.arguments[0] === "-I"
    ) {
      return success(
        JSON.stringify({
          executable: "/usr/bin/python3",
          implementation: "CPython",
          version: "3.12.8",
          versionInfo: [3, 12, 8],
          platform: "linux",
          hasVenv: true,
          hasEnsurepip: true,
          libcName: "glibc",
          libcVersion: "2.39",
        }),
      );
    }
    if (command.arguments[0] === "-m" && command.arguments[1] === "venv") {
      const environmentDirectory = command.arguments[2];
      if (environmentDirectory === undefined) {
        throw new Error("Missing environment directory");
      }
      const binDirectory = join(environmentDirectory, "bin");
      await mkdir(binDirectory, { recursive: true });
      await writeFile(join(binDirectory, "python"), "", { mode: 0o755 });
      return success();
    }
    if (command.arguments[0] === "-m" && command.arguments[1] === "pip") {
      const serverPath = join(dirname(command.executablePath), "vllm");
      await writeFile(
        serverPath,
        `#!${command.executablePath}\nprint('vllm')\n`,
        { mode: 0o755 },
      );
      return success();
    }
    if (command.arguments[0] === "-I") {
      const environmentDirectory = await realpath(
        dirname(dirname(command.executablePath)),
      );
      return success(
        JSON.stringify({
          distributionVersion: "0.26.0",
          moduleAvailable: true,
          implementation: "CPython",
          pythonVersion: "3.12.8",
          versionInfo: [3, 12, 8],
          prefix: environmentDirectory,
          basePrefix: "/usr",
        }),
      );
    }
    throw new Error(`Unexpected command: ${command.executablePath}`);
  }
}

class FakeFileSystem implements PythonRuntimeFileSystem {
  public readonly ensuredDirectories: string[] = [];
  public readonly removedDirectories: string[] = [];
  public readonly removedPaths: string[] = [];
  public readonly renamedDirectories: Array<{
    readonly sourcePath: string;
    readonly destinationPath: string;
  }> = [];
  public failAliasActivation = false;
  private readonly directories = new Set<string>();
  private readonly symbolicLinks = new Map<string, string>();

  public constructor(
    private readonly commandExecutor: FakeCommandExecutor,
    public environmentExists = false,
  ) {
    commandExecutor.virtualEnvironmentCreated = (path) => {
      this.directories.add(path);
    };
    commandExecutor.resolveEnvironmentPrefix = (path) => this.realPath(path);
  }

  public async pathExists(path: string): Promise<boolean> {
    const executableMatch = /^(.*)\/bin\/(?:python|vllm)$/u.exec(path);
    if (executableMatch !== null) {
      const environmentDirectory = executableMatch[1];
      return (
        environmentDirectory !== undefined &&
        (await this.getPathKindFollowingLinks(environmentDirectory)) ===
          "directory"
      );
    }
    return (await this.getPathKindFollowingLinks(path)) !== "missing";
  }

  public async isExecutableFile(path: string): Promise<boolean> {
    return this.commandExecutor.serverExecutableValid && this.pathExists(path);
  }

  public async getPathKind(
    path: string,
  ): Promise<"missing" | "file" | "directory" | "symbolicLink" | "other"> {
    if (path === "/") {
      return "directory";
    }
    if (this.symbolicLinks.has(path)) {
      return "symbolicLink";
    }
    if (this.environmentExists && path.endsWith("/venv")) {
      return "directory";
    }
    return this.directories.has(path) ? "directory" : "missing";
  }

  public async realPath(path: string): Promise<string> {
    const linkTarget = this.symbolicLinks.get(path);
    if (linkTarget !== undefined) {
      return this.realPath(resolve(dirname(path), linkTarget));
    }
    if ((await this.getPathKind(path)) !== "directory") {
      throw new Error(`Cannot resolve missing path: ${path}`);
    }
    return normalize(path);
  }

  public async readSymbolicLink(path: string): Promise<string> {
    const linkTarget = this.symbolicLinks.get(path);
    if (linkTarget === undefined) {
      throw new Error(`Not a symbolic link: ${path}`);
    }
    return linkTarget;
  }

  public async ensureDirectory(path: string): Promise<void> {
    this.ensuredDirectories.push(path);
    this.directories.add(path);
  }

  public async removeDirectory(path: string): Promise<void> {
    this.removedDirectories.push(path);
    this.directories.delete(path);
    if (path.endsWith("/venv")) {
      this.environmentExists = false;
    }
  }

  public async removePath(path: string): Promise<void> {
    this.removedPaths.push(path);
    this.symbolicLinks.delete(path);
    this.directories.delete(path);
    if (path.endsWith("/venv")) {
      this.environmentExists = false;
    }
  }

  public async createDirectorySymbolicLink(
    target: string,
    path: string,
  ): Promise<void> {
    if ((await this.getPathKind(path)) !== "missing") {
      throw new Error(`Path already exists: ${path}`);
    }
    this.symbolicLinks.set(path, target);
  }

  public async renamePath(
    sourcePath: string,
    destinationPath: string,
  ): Promise<void> {
    this.renamedDirectories.push({ sourcePath, destinationPath });
    const linkTarget = this.symbolicLinks.get(sourcePath);
    if (linkTarget !== undefined) {
      if (
        sourcePath.endsWith("/.venv.next") &&
        destinationPath.endsWith("/venv") &&
        this.failAliasActivation
      ) {
        throw new Error("simulated alias activation rename failure");
      }
      this.symbolicLinks.delete(sourcePath);
      this.symbolicLinks.set(destinationPath, linkTarget);
      this.environmentExists = destinationPath.endsWith("/venv");
      return;
    }
    if (sourcePath.endsWith("/venv") && this.environmentExists) {
      this.environmentExists = false;
      this.directories.add(destinationPath);
      return;
    }
    if (
      destinationPath.endsWith("/venv") &&
      this.directories.has(sourcePath)
    ) {
      this.directories.delete(sourcePath);
      this.environmentExists = true;
      return;
    }
    assert.fail(`Unexpected rename: ${sourcePath} -> ${destinationPath}`);
  }

  public setManagedAlias(aliasPath: string, target: string): void {
    this.environmentExists = true;
    this.symbolicLinks.set(aliasPath, target);
    this.directories.add(resolve(dirname(aliasPath), target));
  }

  public getSymbolicLinkTarget(path: string): string | undefined {
    return this.symbolicLinks.get(path);
  }

  private async getPathKindFollowingLinks(
    path: string,
  ): Promise<"missing" | "directory"> {
    const linkTarget = this.symbolicLinks.get(path);
    if (linkTarget !== undefined) {
      return this.getPathKindFollowingLinks(resolve(dirname(path), linkTarget));
    }
    return (await this.getPathKind(path)) === "directory"
      ? "directory"
      : "missing";
  }
}

const noOpInstallLock = async (): Promise<{ release(): Promise<void> }> => ({
  async release(): Promise<void> {},
});

test("builds a shell-free venv and exact pip package installation plan", () => {
  const plan = createPythonRuntimeInstallPlan({
    definition: sglangRuntimeDefinition,
    packageVersion: "0.5.15.post1",
    installationDirectory: "/managed/sglang",
    systemPythonExecutablePath: "/usr/bin/python3",
  });

  assert.deepEqual(plan.createVirtualEnvironmentCommand, {
    executablePath: "/usr/bin/python3",
    arguments: ["-m", "venv", "/managed/sglang/venv"],
    shell: false,
  });
  assert.deepEqual(plan.installPackageCommand, {
    executablePath: "/managed/sglang/venv/bin/python",
    arguments: [
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      "--no-input",
      "sglang==0.5.15.post1",
    ],
    shell: false,
  });
});

test("rejects root, unnormalized, and whitespace-padded installation paths", () => {
  for (const installationDirectory of [
    "/",
    "/managed/../vllm",
    " /managed/vllm",
    "/managed/vllm/",
  ]) {
    assert.throws(
      () =>
        createPythonRuntimeInstallPlan({
          definition: vllmRuntimeDefinition,
          packageVersion: "0.26.0",
          installationDirectory,
          systemPythonExecutablePath: "/usr/bin/python3",
        }),
      (error: unknown) =>
        error instanceof AlriError && error.code === "invalidArguments",
    );
  }
});

test("installs SGLang into only the ALRI-managed virtual environment", async () => {
  const commandExecutor = new FakeCommandExecutor("0.5.16");
  const fileSystem = new FakeFileSystem(commandExecutor);
  const installer = new PythonRuntimeInstaller(sglangRuntimeDefinition, {
    commandExecutor,
    fileSystem,
    platform: "linux",
    architecture: "x64",
    createId: () => "install",
    acquireInstallLock: noOpInstallLock,
  });

  const controller = new AbortController();
  const installed = await installer.install({
    installationDirectory: "/managed/sglang",
    pythonExecutablePath: "/usr/bin/python3",
    signal: controller.signal,
  });

  const pipCommand = commandExecutor.commands.find(
    (command) => command.arguments[1] === "pip",
  );
  assert.ok(pipCommand);
  assert.equal(
    pipCommand.executablePath,
    "/managed/sglang/environments/install/bin/python",
  );
  assert.equal(pipCommand.arguments.at(-1), "sglang==0.5.16");
  const venvCommandIndex = commandExecutor.commands.findIndex(
    (command) => command.arguments[1] === "venv",
  );
  const pipCommandIndex = commandExecutor.commands.findIndex(
    (command) => command.arguments[1] === "pip",
  );
  assert.equal(
    commandExecutor.runOptions[venvCommandIndex]?.signal,
    controller.signal,
  );
  assert.equal(
    commandExecutor.runOptions[pipCommandIndex]?.signal,
    controller.signal,
  );
  for (const [index, command] of commandExecutor.commands.entries()) {
    if (
      command.executablePath === "/usr/bin/python3" ||
      command.executablePath === "nvidia-smi"
    ) {
      assert.equal(commandExecutor.runOptions[index]?.signal, controller.signal);
    }
  }
  assert.equal(
    commandExecutor.commands.some(
      (command) =>
        command.executablePath === "/usr/bin/python3" &&
        command.arguments.includes("pip"),
    ),
    false,
  );
  assert.equal(
    commandExecutor.commands.every(
      (command) => (command as ShellFreeCommandSpec).shell === false,
    ),
    true,
  );
  assert.deepEqual(fileSystem.ensuredDirectories, [
    "/managed/sglang",
    "/managed/sglang/environments",
  ]);
  assert.equal(
    fileSystem.getSymbolicLinkTarget("/managed/sglang/venv"),
    "environments/install",
  );
  assert.equal(installed.serverExecutablePath, "/managed/sglang/venv/bin/python");
  assert.equal(installed.manifestMetadata.runtime, "sglang");
  assert.equal(installed.manifestMetadata.runtimeVersion, "0.5.16");
  assert.equal(installed.manifestMetadata.package.name, "sglang");
  assert.equal(installed.manifestMetadata.package.cudaVariant, "cu130");
  assert.equal(installed.manifestMetadata.backend, "cuda");
  assert.equal(
    installed.manifestMetadata.serverEntryPoint.executableRelativePath,
    "venv/bin/python",
  );
  assert.deepEqual(
    installed.manifestMetadata.serverEntryPoint.leadingArguments,
    ["-m", "sglang.launch_server"],
  );
});

test("uses explicit bounded timeouts without weakening cancellation", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  const controller = new AbortController();
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem: new FakeFileSystem(commandExecutor),
    platform: "linux",
    architecture: "x64",
    createId: () => "timeout-policy",
    acquireInstallLock: noOpInstallLock,
  });

  await installer.install({
    installationDirectory: "/managed/vllm",
    pythonExecutablePath: "/usr/bin/python3",
    signal: controller.signal,
  });

  const timeoutFor = (
    predicate: (command: CommandSpec) => boolean,
  ): number | undefined => {
    const index = commandExecutor.commands.findIndex(predicate);
    assert.notEqual(index, -1);
    return commandExecutor.runOptions[index]?.timeoutMilliseconds;
  };
  assert.equal(
    timeoutFor(
      (command) =>
        command.executablePath === "/usr/bin/python3" &&
        command.arguments[0] === "-I",
    ),
    15_000,
  );
  assert.deepEqual(
    commandExecutor.commands.flatMap((command, index) =>
      command.executablePath === "nvidia-smi"
        ? [commandExecutor.runOptions[index]?.timeoutMilliseconds]
        : [],
    ),
    [15_000, 15_000],
  );
  assert.equal(
    timeoutFor((command) => command.arguments[1] === "venv"),
    10 * 60 * 1_000,
  );
  assert.equal(
    timeoutFor((command) => command.arguments[1] === "pip"),
    60 * 60 * 1_000,
  );
  assert.deepEqual(
    commandExecutor.commands.flatMap((command, index) =>
      command.arguments[0] === "-I" &&
      command.executablePath !== "/usr/bin/python3"
        ? [commandExecutor.runOptions[index]?.timeoutMilliseconds]
        : [],
    ),
    [30_000, 30_000],
  );
  assert.equal(
    commandExecutor.runOptions.every(
      (options) => options?.signal === controller.signal,
    ),
    true,
  );
  assert.equal(
    commandExecutor.runOptions.every(
      (options) => options?.timeoutMilliseconds !== undefined,
    ),
    true,
  );
});

test("uses the canonical sys.executable returned for an automatic Python candidate", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  const fileSystem = new FakeFileSystem(commandExecutor);
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem,
    platform: "linux",
    architecture: "x64",
    pythonExecutableCandidates: ["python3"],
    createId: () => "canonical-python",
    acquireInstallLock: noOpInstallLock,
  });

  await installer.install({ installationDirectory: "/managed/vllm" });

  const createEnvironmentCommand = commandExecutor.commands.find(
    (command) => command.arguments[1] === "venv",
  );
  assert.equal(createEnvironmentCommand?.executablePath, "/usr/bin/python3");
});

test("uses an optional exact vLLM package version and records its console entry point", async () => {
  const commandExecutor = new FakeCommandExecutor("0.25.1");
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem: new FakeFileSystem(commandExecutor),
    platform: "linux",
    architecture: "arm64",
    createId: () => "install",
    acquireInstallLock: noOpInstallLock,
  });

  const installed = await installer.install({
    installationDirectory: "/managed/vllm",
    packageVersion: "0.25.1",
    pythonExecutablePath: "/usr/bin/python3",
  });

  const pipCommand = commandExecutor.commands.find(
    (command) => command.arguments[1] === "pip",
  );
  assert.equal(pipCommand?.arguments.at(-1), "vllm==0.25.1");
  assert.deepEqual(pipCommand?.arguments.slice(-3), [
    "--extra-index-url",
    "https://download.pytorch.org/whl/cu129",
    "vllm==0.25.1",
  ]);
  assert.equal(
    commandExecutor.installedConsoleScriptShebang,
    "#!/managed/vllm/environments/install/bin/python",
  );
  assert.equal(installed.serverExecutablePath, "/managed/vllm/venv/bin/vllm");
  assert.equal(installed.manifestMetadata.package.version, "0.25.1");
  assert.equal(
    installed.manifestMetadata.serverEntryPoint.executableRelativePath,
    "venv/bin/vllm",
  );
  assert.deepEqual(installed.manifestMetadata.serverEntryPoint.leadingArguments, [
    "serve",
  ]);
});

test("keeps a generated console-script shebang on the permanent environment path", async (context) => {
  const temporaryDirectory = await realpath(
    await mkdtemp(join(tmpdir(), "alri-python-shebang-")),
  );
  context.after(async () => {
    await rm(temporaryDirectory, { recursive: true, force: true });
  });
  const installationDirectory = join(temporaryDirectory, "vllm");
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor: new MaterializingFakeCommandExecutor(),
    platform: "linux",
    architecture: "x64",
    createId: () => "permanent",
  });

  const installed = await installer.install({
    installationDirectory,
    pythonExecutablePath: "/usr/bin/python3",
  });

  assert.equal(
    await readFile(installed.serverExecutablePath, "utf8"),
    `#!${join(installationDirectory, "environments", "permanent", "bin", "python")}\nprint('vllm')\n`,
  );
  assert.equal(
    installed.serverExecutablePath,
    join(installationDirectory, "venv", "bin", "vllm"),
  );
  assert.equal(
    await readlink(join(installationDirectory, "venv")),
    "environments/permanent",
  );
});

test("rejects an installation path with a symbolic-link ancestor before creating a candidate", async (context) => {
  const temporaryDirectory = await realpath(
    await mkdtemp(join(tmpdir(), "alri-python-canonical-")),
  );
  context.after(async () => {
    await rm(temporaryDirectory, { recursive: true, force: true });
  });
  const realStorageDirectory = join(temporaryDirectory, "real-storage");
  const linkedStorageDirectory = join(temporaryDirectory, "linked-storage");
  await mkdir(realStorageDirectory, { recursive: true });
  await symlink(realStorageDirectory, linkedStorageDirectory, "dir");
  const installationDirectory = join(linkedStorageDirectory, "vllm");
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor: new MaterializingFakeCommandExecutor(),
    platform: "linux",
    architecture: "x64",
    createId: () => "must-not-install",
  });

  await assert.rejects(
    installer.install({
      installationDirectory,
      pythonExecutablePath: "/usr/bin/python3",
    }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "stateInvalid" &&
      error.message.includes("Installation path ancestor"),
  );
  await assert.rejects(
    stat(join(realStorageDirectory, "vllm")),
    { code: "ENOENT" },
  );
});

test("rejects non-Linux hosts and non-exact versions before probing", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  const nonLinuxInstaller = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem: new FakeFileSystem(commandExecutor),
    platform: "darwin",
    architecture: "arm64",
    acquireInstallLock: noOpInstallLock,
  });

  await assert.rejects(
    nonLinuxInstaller.install({ installationDirectory: "/managed/vllm" }),
    (error: unknown) =>
      error instanceof AlriError && error.code === "unsupportedPlatform",
  );
  assert.equal(commandExecutor.commands.length, 0);

  const linuxInstaller = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem: new FakeFileSystem(commandExecutor),
    platform: "linux",
    architecture: "x64",
    acquireInstallLock: noOpInstallLock,
  });
  await assert.rejects(
    linuxInstaller.install({
      installationDirectory: "/managed/vllm",
      packageVersion: ">=0.26",
    }),
    (error: unknown) =>
      error instanceof AlriError && error.code === "invalidArguments",
  );
  await assert.rejects(
    linuxInstaller.install({
      installationDirectory: "/managed/vllm",
      packageVersion: " 0.26.0",
    }),
    (error: unknown) =>
      error instanceof AlriError && error.code === "invalidArguments",
  );
  assert.equal(commandExecutor.commands.length, 0);
});

test("reports missing NVIDIA/CUDA support without attempting to install it", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  commandExecutor.failNvidia = true;
  const fileSystem = new FakeFileSystem(commandExecutor);
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem,
    platform: "linux",
    architecture: "x64",
    acquireInstallLock: noOpInstallLock,
  });

  await assert.rejects(
    installer.install({
      installationDirectory: "/managed/vllm",
      pythonExecutablePath: "/usr/bin/python3",
    }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("nvidia-smi") &&
      error.hint?.includes("never installs GPU drivers or CUDA") === true,
  );
  assert.deepEqual(fileSystem.ensuredDirectories, []);
  assert.equal(
    commandExecutor.commands.some((command) =>
      ["apt", "apt-get", "nvcc"].includes(command.executablePath),
    ),
    false,
  );
});

test("preserves cancellation errors from probes and package commands", async () => {
  for (const cancelledCommand of ["nvidia-smi", "pip"] as const) {
    const commandExecutor = new FakeCommandExecutor("0.26.0");
    const cancellation = new AlriError(
      `cancelled during ${cancelledCommand}`,
      { code: "cancelled" },
    );
    commandExecutor.forcedError = (command) =>
      command.executablePath === cancelledCommand ||
      command.arguments[1] === cancelledCommand
        ? cancellation
        : undefined;
    const fileSystem = new FakeFileSystem(commandExecutor);
    const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
      commandExecutor,
      fileSystem,
      platform: "linux",
      architecture: "x64",
      createId: () => `cancel-${cancelledCommand}`,
      acquireInstallLock: noOpInstallLock,
    });

    await assert.rejects(
      installer.install({
        installationDirectory: "/managed/vllm",
        pythonExecutablePath: "/usr/bin/python3",
        signal: new AbortController().signal,
      }),
      (error: unknown) => error === cancellation,
    );
  }
});

test("diagnoses an NVIDIA driver that cannot support the pinned CUDA runtime", () => {
  assert.throws(
    () =>
      assertCompatibleNvidiaEnvironment(vllmRuntimeDefinition, {
        driverVersion: "570.00",
        driverSupportedCudaVersion: "12.8",
        devices: [
          { name: "NVIDIA H100 80GB HBM3", computeCapability: "9.0" },
        ],
      }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("CUDA 12.8") &&
      error.message.includes("CUDA 12.9") &&
      error.hint?.includes("outside ALRI") === true,
  );
});

test("rejects a package probe whose sys.prefix escapes the candidate", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  commandExecutor.installedPrefixOverride = "/outside/environment";
  const fileSystem = new FakeFileSystem(commandExecutor);
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem,
    platform: "linux",
    architecture: "x64",
    createId: () => "wrong-prefix",
    acquireInstallLock: noOpInstallLock,
  });

  await assert.rejects(
    installer.install({
      installationDirectory: "/managed/vllm",
      pythonExecutablePath: "/usr/bin/python3",
    }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("not the planned environment"),
  );
  assert.equal(
    fileSystem.removedDirectories.includes(
      "/managed/vllm/environments/wrong-prefix",
    ),
    true,
  );
});

test("rejects a missing or non-executable server entry point", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  commandExecutor.serverExecutableValid = false;
  const fileSystem = new FakeFileSystem(commandExecutor);
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem,
    platform: "linux",
    architecture: "x64",
    createId: () => "non-executable",
    acquireInstallLock: noOpInstallLock,
  });

  await assert.rejects(
    installer.install({
      installationDirectory: "/managed/vllm",
      pythonExecutablePath: "/usr/bin/python3",
    }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("executable regular-file server entry point"),
  );
  assert.equal(
    fileSystem.removedDirectories.includes(
      "/managed/vllm/environments/non-executable",
    ),
    true,
  );
});

test("removes only the permanent candidate when exact package installation fails", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  commandExecutor.failPackageInstall = true;
  const fileSystem = new FakeFileSystem(commandExecutor);
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem,
    platform: "linux",
    architecture: "x64",
    createId: () => "failed-install",
    acquireInstallLock: noOpInstallLock,
  });

  await assert.rejects(
    installer.install({
      installationDirectory: "/managed/vllm",
      pythonExecutablePath: "/usr/bin/python3",
    }),
    (error: unknown) =>
      error instanceof AlriError && error.message.includes("vllm==0.26.0"),
  );
  assert.equal(
    fileSystem.removedDirectories.every(
      (path) => path === "/managed/vllm/environments/failed-install",
    ),
    true,
  );
  assert.equal(fileSystem.environmentExists, false);
});

test("preserves the primary failure when lock release also fails", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  commandExecutor.failPackageInstall = true;
  const fileSystem = new FakeFileSystem(commandExecutor);
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem,
    platform: "linux",
    architecture: "x64",
    createId: () => "release-failure",
    acquireInstallLock: async () => ({
      async release(): Promise<void> {
        throw new Error("simulated release failure");
      },
    }),
  });

  await assert.rejects(
    installer.install({
      installationDirectory: "/managed/vllm",
      pythonExecutablePath: "/usr/bin/python3",
    }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "stateInvalid" &&
      error.cause instanceof AggregateError &&
      error.cause.errors.some(
        (cause) =>
          cause instanceof AlriError && cause.message.includes("vllm==0.26.0"),
      ) &&
      error.cause.errors.some(
        (cause) =>
          cause instanceof Error && cause.message.includes("release failure"),
      ),
  );
});

test("refuses an unowned legacy venv directory without mutation", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  const fileSystem = new FakeFileSystem(commandExecutor, true);
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem,
    platform: "linux",
    architecture: "x64",
    createId: () => "failed-reinstall",
    acquireInstallLock: noOpInstallLock,
  });

  await assert.rejects(
    installer.install({
      installationDirectory: "/managed/vllm",
      pythonExecutablePath: "/usr/bin/python3",
      reinstall: true,
    }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "stateInvalid" &&
      error.message.includes("legacy virtual environment directory"),
  );

  assert.equal(fileSystem.environmentExists, true);
  assert.equal(
    fileSystem.removedDirectories.includes("/managed/vllm/venv"),
    false,
  );
  assert.deepEqual(fileSystem.renamedDirectories, []);
  assert.equal(
    commandExecutor.commands.some(
      (command) =>
        command.arguments[0] === "-m" && command.arguments[1] === "venv",
    ),
    false,
  );
});

test("keeps a managed alias continuously available when activation rename fails", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  const fileSystem = new FakeFileSystem(commandExecutor);
  fileSystem.setManagedAlias(
    "/managed/vllm/venv",
    "environments/previous",
  );
  fileSystem.failAliasActivation = true;
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem,
    platform: "linux",
    architecture: "x64",
    createId: () => "rollback",
    acquireInstallLock: noOpInstallLock,
  });

  await assert.rejects(
    installer.install({
      installationDirectory: "/managed/vllm",
      pythonExecutablePath: "/usr/bin/python3",
      reinstall: true,
    }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("Unable to activate the Python runtime"),
  );

  assert.equal(fileSystem.environmentExists, true);
  assert.equal(
    fileSystem.getSymbolicLinkTarget("/managed/vllm/venv"),
    "environments/previous",
  );
  assert.equal(
    await fileSystem.getPathKind("/managed/vllm/.venv.backup"),
    "missing",
  );
  assert.deepEqual(fileSystem.renamedDirectories, [
    {
      sourcePath: "/managed/vllm/.venv.next",
      destinationPath: "/managed/vllm/venv",
    },
    {
      sourcePath: "/managed/vllm/.venv.backup",
      destinationPath: "/managed/vllm/venv",
    },
  ]);
});

test("stops without mutation when an interrupted transaction marker exists", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  const fileSystem = new FakeFileSystem(commandExecutor);
  await fileSystem.createDirectorySymbolicLink(
    "environments/interrupted",
    "/managed/vllm/.venv.next",
  );
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem,
    platform: "linux",
    architecture: "x64",
    createId: () => "must-not-install",
    acquireInstallLock: noOpInstallLock,
  });

  await assert.rejects(
    installer.install({
      installationDirectory: "/managed/vllm",
      pythonExecutablePath: "/usr/bin/python3",
      reinstall: true,
    }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.code === "stateInvalid" &&
      error.message.includes("transaction path already exists"),
  );
  assert.equal(
    commandExecutor.commands.some(
      (command) =>
        command.arguments[0] === "-m" && command.arguments[1] === "venv",
    ),
    false,
  );
  assert.deepEqual(fileSystem.renamedDirectories, []);
});

test("atomically replaces a managed link and retires its previous environment", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  const fileSystem = new FakeFileSystem(commandExecutor);
  fileSystem.setManagedAlias(
    "/managed/vllm/venv",
    "environments/previous",
  );
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem,
    platform: "linux",
    architecture: "x64",
    createId: () => "replacement",
    acquireInstallLock: noOpInstallLock,
  });

  const installed = await installer.install({
    installationDirectory: "/managed/vllm",
    pythonExecutablePath: "/usr/bin/python3",
    reinstall: true,
  });

  assert.equal(
    fileSystem.getSymbolicLinkTarget("/managed/vllm/venv"),
    "environments/replacement",
  );
  assert.equal(installed.virtualEnvironmentDirectory, "/managed/vllm/venv");
  assert.equal(
    fileSystem.removedDirectories.includes(
      "/managed/vllm/environments/previous",
    ),
    false,
  );
  assert.equal(
    fileSystem.removedDirectories.includes(
      "/managed/vllm/environments/replacement",
    ),
    false,
  );
  assert.equal(
    fileSystem.removedPaths.includes(
      "/managed/vllm/.venv.backup",
    ),
    true,
  );
});

test("rolls back a managed link when post-activation verification fails", async () => {
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  commandExecutor.failAliasVerification = true;
  const fileSystem = new FakeFileSystem(commandExecutor);
  fileSystem.setManagedAlias(
    "/managed/vllm/venv",
    "environments/previous",
  );
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem,
    platform: "linux",
    architecture: "x64",
    createId: () => "failed-validation",
    acquireInstallLock: noOpInstallLock,
  });

  await assert.rejects(
    installer.install({
      installationDirectory: "/managed/vllm",
      pythonExecutablePath: "/usr/bin/python3",
      reinstall: true,
    }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("Unable to activate the Python runtime"),
  );

  assert.equal(
    fileSystem.getSymbolicLinkTarget("/managed/vllm/venv"),
    "environments/previous",
  );
  assert.equal(
    fileSystem.removedDirectories.includes(
      "/managed/vllm/environments/failed-validation",
    ),
    true,
  );
  assert.equal(
    fileSystem.removedDirectories.includes(
      "/managed/vllm/environments/previous",
    ),
    false,
  );
});

test("rejects absolute and escaping managed alias targets without mutation", async () => {
  for (const linkTarget of ["/outside/environment", "../outside"] as const) {
    const commandExecutor = new FakeCommandExecutor("0.26.0");
    const fileSystem = new FakeFileSystem(commandExecutor);
    fileSystem.setManagedAlias("/managed/vllm/venv", linkTarget);
    const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
      commandExecutor,
      fileSystem,
      platform: "linux",
      architecture: "x64",
      createId: () => "must-not-install",
      acquireInstallLock: noOpInstallLock,
    });

    await assert.rejects(
      installer.install({
        installationDirectory: "/managed/vllm",
        pythonExecutablePath: "/usr/bin/python3",
        reinstall: true,
      }),
      (error: unknown) =>
        error instanceof AlriError &&
        error.code === "stateInvalid" &&
        error.message.includes("symbolic link target"),
    );
    assert.equal(
      commandExecutor.commands.some(
        (command) =>
          command.arguments[0] === "-m" && command.arguments[1] === "venv",
      ),
      false,
    );
    assert.deepEqual(fileSystem.removedDirectories, []);
    assert.deepEqual(fileSystem.renamedDirectories, []);
  }
});

test("rejects a concurrent install while the per-venv lock is held", async (context) => {
  const temporaryDirectory = await realpath(
    await mkdtemp(join(tmpdir(), "alri-python-lock-")),
  );
  context.after(async () => {
    await rm(temporaryDirectory, { recursive: true, force: true });
  });
  const installationDirectory = join(temporaryDirectory, "vllm");
  await mkdir(installationDirectory, { recursive: true });

  let signalPackageInstallStarted: (() => void) | undefined;
  const packageInstallStarted = new Promise<void>((resolve) => {
    signalPackageInstallStarted = resolve;
  });
  let allowPackageInstall: (() => void) | undefined;
  const packageInstallGate = new Promise<void>((resolve) => {
    allowPackageInstall = resolve;
  });
  const commandExecutor = new FakeCommandExecutor("0.26.0");
  commandExecutor.packageInstallStarted = signalPackageInstallStarted;
  commandExecutor.packageInstallGate = packageInstallGate;
  const installer = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor,
    fileSystem: new FakeFileSystem(commandExecutor),
    platform: "linux",
    architecture: "x64",
    createId: () => "concurrent",
  });

  const firstInstall = installer.install({
    installationDirectory,
    pythonExecutablePath: "/usr/bin/python3",
  });
  await packageInstallStarted;

  await assert.rejects(
    installer.install({
      installationDirectory,
      pythonExecutablePath: "/usr/bin/python3",
    }),
    (error: unknown) =>
      error instanceof AlriError &&
      error.message.includes("Another ALRI operation holds"),
  );

  allowPackageInstall?.();
  await firstInstall;
  await assert.rejects(
    stat(join(installationDirectory, "venv.install.lock")),
    { code: "ENOENT" },
  );
});

function success(stdout = ""): CommandResult {
  return { exitCode: 0, signal: null, stdout, stderr: "" };
}

function failure(stderr: string): CommandResult {
  return { exitCode: 1, signal: null, stdout: "", stderr };
}
