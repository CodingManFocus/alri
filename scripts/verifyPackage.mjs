import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";

const temporaryDirectoryPrefix = "alri-package-verification-";
const maximumCommandOutputBytes = 2 * 1024 * 1024;
const maximumFailureOutputCharacters = 8_000;
const commandTimeoutMilliseconds = 5 * 60 * 1_000;
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function verifyPackage(rootDirectory) {
  const packageDirectory = join(rootDirectory, "package");
  const cacheDirectory = join(rootDirectory, "npm-cache");
  const consumerDirectory = join(rootDirectory, "consumer");
  await Promise.all([
    mkdir(packageDirectory, { recursive: true }),
    mkdir(cacheDirectory, { recursive: true }),
    mkdir(consumerDirectory, { recursive: true }),
  ]);

  const packResult = runNpm(
    [
      "pack",
      "--json",
      "--dry-run=false",
      "--ignore-scripts=false",
      "--foreground-scripts=false",
      "--pack-destination",
      packageDirectory,
      "--cache",
      cacheDirectory,
    ],
    projectRoot,
  );
  const packageDescription = parsePackageDescription(packResult.stdout);
  verifyPackageEntries(packageDescription.files);

  const tarballPath = resolveTarballPath(
    packageDirectory,
    packageDescription.filename,
  );
  const tarballStats = await stat(tarballPath);
  if (!tarballStats.isFile()) {
    throw new Error(`npm pack did not create a regular file: ${tarballPath}`);
  }

  await writeConsumerFiles(consumerDirectory);
  runNpm(
    [
      "install",
      "--dry-run=false",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--package-lock=false",
      tarballPath,
      "--cache",
      cacheDirectory,
    ],
    consumerDirectory,
  );
  runCommand(process.execPath, ["verify.mjs"], consumerDirectory);
  runCommand(
    process.execPath,
    [
      join(projectRoot, "node_modules", "typescript", "bin", "tsc"),
      "--project",
      "tsconfig.json",
    ],
    consumerDirectory,
  );

  process.stdout.write(
    `Verified ${packageDescription.filename} (${packageDescription.files.length} files).\n`,
  );
}

function runNpm(arguments_, workingDirectory) {
  const npmCommand = createNpmCommand(arguments_);
  return runCommand(
    npmCommand.executablePath,
    npmCommand.arguments,
    workingDirectory,
  );
}

function createNpmCommand(arguments_) {
  const npmExecutablePath = process.env.npm_execpath?.trim();
  if (npmExecutablePath !== undefined && npmExecutablePath.length > 0) {
    return {
      executablePath: process.env.npm_node_execpath?.trim() || process.execPath,
      arguments: [npmExecutablePath, ...arguments_],
    };
  }

  if (process.platform === "win32") {
    throw new Error(
      "npm_execpath is unavailable. Run package verification through its npm script.",
    );
  }
  return {
    executablePath: "npm",
    arguments: arguments_,
  };
}

function runCommand(executablePath, arguments_, workingDirectory) {
  const result = spawnSync(executablePath, arguments_, {
    cwd: workingDirectory,
    encoding: "utf8",
    maxBuffer: maximumCommandOutputBytes,
    shell: false,
    timeout: commandTimeoutMilliseconds,
    windowsHide: true,
  });
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";

  if (result.error !== undefined) {
    throw new Error(
      formatCommandFailure(
        executablePath,
        arguments_,
        stdout,
        stderr,
        result.error.message,
      ),
      { cause: result.error },
    );
  }
  if (result.status !== 0) {
    throw new Error(
      formatCommandFailure(
        executablePath,
        arguments_,
        stdout,
        stderr,
        `exit status ${String(result.status)}${
          result.signal === null ? "" : `, signal ${result.signal}`
        }`,
      ),
    );
  }

  return {
    stdout,
    stderr,
  };
}

function formatCommandFailure(
  executablePath,
  arguments_,
  stdout,
  stderr,
  reason,
) {
  const command = [executablePath, ...arguments_]
    .map((argument) => JSON.stringify(argument))
    .join(" ");
  return [
    `Command failed (${reason}): ${command}`,
    `stdout:\n${boundFailureOutput(stdout)}`,
    `stderr:\n${boundFailureOutput(stderr)}`,
  ].join("\n");
}

function boundFailureOutput(value) {
  if (value.length <= maximumFailureOutputCharacters) {
    return value;
  }
  return `${value.slice(0, maximumFailureOutputCharacters)}\n[output truncated]`;
}

function parsePackageDescription(stdout) {
  let value;
  try {
    value = JSON.parse(stdout);
  } catch (error) {
    throw new Error("npm pack did not return valid JSON.", { cause: error });
  }

  if (!Array.isArray(value) || value.length !== 1) {
    throw new Error("npm pack must describe exactly one package.");
  }
  const description = value[0];
  if (
    typeof description !== "object" ||
    description === null ||
    typeof description.filename !== "string" ||
    !Array.isArray(description.files)
  ) {
    throw new Error("npm pack returned an invalid package description.");
  }

  const files = description.files.map((file, index) => {
    if (
      typeof file !== "object" ||
      file === null ||
      typeof file.path !== "string"
    ) {
      throw new Error(`npm pack returned an invalid files[${index}].path.`);
    }
    return file.path.replaceAll("\\", "/");
  });

  return { filename: description.filename, files };
}

function verifyPackageEntries(files) {
  const fileSet = new Set(files);
  const requiredFiles = [
    "dist/src/index.js",
    "dist/src/index.d.ts",
    "dist/src/cli.js",
  ];
  const missingFiles = requiredFiles.filter((file) => !fileSet.has(file));
  if (missingFiles.length > 0) {
    throw new Error(
      `Package is missing required build output: ${missingFiles.join(", ")}`,
    );
  }

  const forbiddenFile = files.find(
    (file) =>
      file === "src" ||
      file.startsWith("src/") ||
      file === "test" ||
      file.startsWith("test/") ||
      file === "dist/test" ||
      file.startsWith("dist/test/"),
  );
  if (forbiddenFile !== undefined) {
    throw new Error(`Package contains a forbidden source/test file: ${forbiddenFile}`);
  }
}

function resolveTarballPath(packageDirectory, filename) {
  if (
    filename.length === 0 ||
    filename !== basename(filename) ||
    filename.includes("\0") ||
    !filename.endsWith(".tgz")
  ) {
    throw new Error(`npm pack returned an unsafe filename: ${filename}`);
  }

  const tarballPath = resolve(packageDirectory, filename);
  const relativePath = relative(packageDirectory, tarballPath);
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
    throw new Error(`npm pack returned a filename outside its destination: ${filename}`);
  }
  return tarballPath;
}

async function writeConsumerFiles(consumerDirectory) {
  const consumerPackage = {
    name: "alri-package-consumer",
    version: "1.0.0",
    private: true,
    type: "module",
  };
  await writeFile(
    join(consumerDirectory, "package.json"),
    `${JSON.stringify(consumerPackage, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await writeFile(
    join(consumerDirectory, "verify.mjs"),
    `${consumerVerificationSource.trim()}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await writeFile(
    join(consumerDirectory, "consumer.ts"),
    `${consumerTypeScriptSource.trim()}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await writeFile(
    join(consumerDirectory, "tsconfig.json"),
    `${JSON.stringify(consumerTypeScriptConfiguration, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

const consumerVerificationSource = String.raw`
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

import * as alri from "@codingmanfocus/alri";

const expectedFunctionExports = [
  "createAlri",
  "createOpenAiCompatibleClient",
  "AlriError",
];
for (const exportName of expectedFunctionExports) {
  if (typeof alri[exportName] !== "function") {
    throw new Error(
      "Expected package root export " + exportName + " to be a function.",
    );
  }
}
if (typeof alri.packageVersion !== "string" || alri.packageVersion.length === 0) {
  throw new Error("Expected packageVersion to be a non-empty string.");
}

let deepImportError;
try {
  await import("@codingmanfocus/alri/bootstrap/createCliApplication.js");
} catch (error) {
  deepImportError = error;
}
if (deepImportError?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") {
  throw new Error(
    "Expected private deep import to fail with ERR_PACKAGE_PATH_NOT_EXPORTED.",
    { cause: deepImportError },
  );
}

const packageDirectory = resolve("node_modules", "@codingmanfocus", "alri");
const packageManifest = JSON.parse(
  await readFile(join(packageDirectory, "package.json"), "utf8"),
);
const declaredBin =
  typeof packageManifest.bin === "string"
    ? packageManifest.bin
    : packageManifest.bin?.alri;
if (typeof declaredBin !== "string" || declaredBin.length === 0) {
  throw new Error("Installed package does not declare the alri bin.");
}

const binPath = resolve(packageDirectory, declaredBin);
const relativeBinPath = relative(packageDirectory, binPath);
if (relativeBinPath.startsWith("..") || isAbsolute(relativeBinPath)) {
  throw new Error("Installed package declares a bin outside its package directory.");
}
const binStats = await stat(binPath);
if (!binStats.isFile()) {
  throw new Error("Installed package alri bin is not a regular file.");
}
if (alri.packageVersion !== packageManifest.version) {
  throw new Error("packageVersion does not match the installed package manifest.");
}
`;

const consumerTypeScriptSource = String.raw`
import {
  createAlri,
  type AlriRuntimeInstallRequest,
  type AlriServerStartRequest,
  type OpenAiCompatibleChatRequest,
} from "@codingmanfocus/alri";

const runtimeRequest: AlriRuntimeInstallRequest = {
  runtime: "llama.cpp",
  backend: "auto",
};
const serverRequest: AlriServerStartRequest = {
  model: "hf://owner/repository/model.gguf?revision=main",
  host: "127.0.0.1",
  port: 8080,
};
const chatRequest: OpenAiCompatibleChatRequest = {
  model: "model",
  messages: [{ role: "user", content: "Hello" }],
};

// @ts-expect-error A Node-only package must not inject DOM globals.
document.title = "ALRI must not add DOM types";

async function consumePackage(): Promise<void> {
  const alri = createAlri();
  await alri.runtimes.ensure(runtimeRequest);
  const server = await alri.servers.start(serverRequest);
  await server.inference.chat(chatRequest);
  await server.stop();
}

void consumePackage;
`;

const consumerTypeScriptConfiguration = {
  compilerOptions: {
    target: "ES2023",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    exactOptionalPropertyTypes: true,
    lib: ["ES2023"],
    noEmit: true,
    skipLibCheck: false,
    types: [],
  },
  include: ["consumer.ts"],
};

async function removeTemporaryRoot(rootDirectory) {
  const resolvedTemporaryDirectory = resolve(tmpdir());
  const resolvedRoot = resolve(rootDirectory);
  if (
    dirname(resolvedRoot) !== resolvedTemporaryDirectory ||
    !basename(resolvedRoot).startsWith(temporaryDirectoryPrefix)
  ) {
    throw new Error(`Refusing to remove an unsafe temporary path: ${rootDirectory}`);
  }
  await rm(resolvedRoot, { recursive: true, force: true, maxRetries: 3 });
}

const temporaryRoot = await mkdtemp(
  join(tmpdir(), temporaryDirectoryPrefix),
);

try {
  await verifyPackage(temporaryRoot);
} finally {
  await removeTemporaryRoot(temporaryRoot);
}
