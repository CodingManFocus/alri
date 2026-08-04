import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";

import { AlriError } from "../domain/errors.js";

export interface AppPaths {
  readonly rootDirectory: string;
  readonly runtimesDirectory: string;
  readonly modelsDirectory: string;
  readonly logsDirectory: string;
  readonly stateDirectory: string;
  readonly temporaryDirectory: string;
}

export interface AppPathOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
  readonly platform?: NodeJS.Platform;
}

export function resolveAppPaths(options: AppPathOptions = {}): AppPaths {
  const environment = options.environment ?? process.env;
  const homeDirectory = options.homeDirectory ?? homedir();
  const platform = options.platform ?? process.platform;
  const configuredRoot = environment.ALRI_HOME;
  const rootDirectory = requireManagedRootDirectory(
    configuredRoot === undefined || configuredRoot.length === 0
      ? getDefaultRootDirectory(platform, homeDirectory, environment)
      : configuredRoot,
  );

  return Object.freeze({
    rootDirectory,
    runtimesDirectory: join(rootDirectory, "runtimes"),
    modelsDirectory: join(rootDirectory, "models"),
    logsDirectory: join(rootDirectory, "logs"),
    stateDirectory: join(rootDirectory, "state"),
    temporaryDirectory: join(rootDirectory, "tmp"),
  });
}

export async function ensureAppPaths(paths: AppPaths): Promise<void> {
  await Promise.all(
    Object.values(paths).map(async (directory) => {
      await mkdir(directory, { recursive: true });
    }),
  );
}

function getDefaultRootDirectory(
  platform: NodeJS.Platform,
  homeDirectory: string,
  environment: NodeJS.ProcessEnv,
): string {
  if (platform === "darwin") {
    return join(homeDirectory, "Library", "Application Support", "alri");
  }

  if (platform === "win32") {
    return join(
      environment.LOCALAPPDATA?.trim() ||
        join(homeDirectory, "AppData", "Local"),
      "alri",
    );
  }

  return join(
    environment.XDG_DATA_HOME?.trim() || join(homeDirectory, ".local", "share"),
    "alri",
  );
}

function requireManagedRootDirectory(value: string): string {
  if (
    value.length === 0 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value) ||
    !isAbsolute(value) ||
    resolve(value) !== value ||
    parse(value).root === value
  ) {
    throw new AlriError(
      "The ALRI managed root must be a normalized absolute path below a filesystem root.",
      {
        code: "invalidArguments",
        hint: "Set ALRI_HOME to a dedicated absolute directory, not a filesystem root.",
      },
    );
  }
  return value;
}
