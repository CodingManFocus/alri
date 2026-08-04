import { AlriError } from "../domain/errors.js";

type OptionValue = string | boolean | readonly string[];

const booleanOptionNames = new Set([
  "allowNetwork",
  "cachePrompt",
  "continuousBatching",
  "contextShift",
  "copy",
  "detach",
  "disableCudaGraph",
  "dryRun",
  "follow",
  "force",
  "help",
  "json",
  "metrics",
  "mlock",
  "mmap",
  "native",
  "offline",
  "reinstall",
  "slots",
  "source",
  "trustRemoteCode",
  "verbose",
  "version",
  "warmup",
  "yes",
]);

export class CliArguments {
  public readonly positionals: readonly string[];
  public readonly passthrough: readonly string[];
  private readonly options: ReadonlyMap<string, OptionValue>;

  public constructor(
    positionals: readonly string[],
    options: ReadonlyMap<string, OptionValue>,
    passthrough: readonly string[],
  ) {
    this.positionals = positionals;
    this.options = options;
    this.passthrough = passthrough;
  }

  public has(name: string): boolean {
    return this.options.has(toCamelCase(name));
  }

  public getBoolean(name: string, defaultValue = false): boolean {
    const value = this.options.get(toCamelCase(name));
    if (value === undefined) {
      return defaultValue;
    }

    if (typeof value !== "boolean") {
      throw new AlriError(`Option --${name} does not accept a value.`, {
        code: "invalidArguments",
        exitCode: 2,
      });
    }

    return value;
  }

  public getString(name: string): string | undefined {
    const value = this.options.get(toCamelCase(name));
    if (value === undefined) {
      return undefined;
    }

    if (typeof value !== "string") {
      throw new AlriError(`Option --${name} requires a value.`, {
        code: "invalidArguments",
        exitCode: 2,
      });
    }

    return value;
  }

  public getStrings(name: string): readonly string[] {
    const value = this.options.get(toCamelCase(name));
    if (value === undefined) {
      return [];
    }

    if (typeof value === "boolean") {
      throw new AlriError(`Option --${name} requires a value.`, {
        code: "invalidArguments",
        exitCode: 2,
      });
    }

    return typeof value === "string" ? [value] : value;
  }

  public assertOnlyOptions(allowedNames: readonly string[]): void {
    const allowed = new Set(allowedNames.map(toCamelCase));
    const unknown = [...this.options.keys()].filter((name) => !allowed.has(name));
    if (unknown.length === 0) {
      return;
    }

    throw new AlriError(
      `Unknown option${unknown.length === 1 ? "" : "s"}: ${unknown
        .map((name) => `--${toKebabCase(name)}`)
        .join(", ")}`,
      {
        code: "invalidArguments",
        exitCode: 2,
        hint: "Run the command with --help to see available options.",
      },
    );
  }
}

export function parseArguments(argv: readonly string[]): CliArguments {
  const positionals: string[] = [];
  const passthrough: string[] = [];
  const options = new Map<string, OptionValue>();
  let parsingPassthrough = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) {
      continue;
    }

    if (parsingPassthrough) {
      passthrough.push(token);
      continue;
    }

    if (token === "--") {
      parsingPassthrough = true;
      continue;
    }

    if (token === "-h") {
      addOption(options, "help", true);
      continue;
    }

    if (token === "-v") {
      addOption(options, "version", true);
      continue;
    }

    if (!token.startsWith("--")) {
      if (token.startsWith("-") && token !== "-") {
        throw new AlriError(`Unknown short option: ${token}`, {
          code: "invalidArguments",
          exitCode: 2,
          hint: "Use --help to see available options.",
        });
      }

      positionals.push(token);
      continue;
    }

    const equalsIndex = token.indexOf("=");
    if (equalsIndex >= 0) {
      const rawName = token.slice(2, equalsIndex);
      const value = token.slice(equalsIndex + 1);
      validateOptionName(rawName);
      addOption(options, toCamelCase(rawName), value);
      continue;
    }

    const rawName = token.slice(2);
    validateOptionName(rawName);
    if (rawName.startsWith("no-") && rawName.length > 3) {
      addOption(options, toCamelCase(rawName.slice(3)), false);
      continue;
    }

    const optionName = toCamelCase(rawName);
    if (
      optionName === "version" &&
      positionals.length > 0 &&
      nextTokenAcceptsValue(argv[index + 1])
    ) {
      addOption(options, optionName, argv[index + 1] as string);
      index += 1;
      continue;
    }
    if (booleanOptionNames.has(optionName)) {
      addOption(options, optionName, true);
      continue;
    }

    const nextToken = argv[index + 1];
    if (nextToken !== undefined && !nextToken.startsWith("-")) {
      addOption(options, optionName, nextToken);
      index += 1;
      continue;
    }

    addOption(options, optionName, true);
  }

  return new CliArguments(positionals, options, passthrough);
}

function addOption(
  options: Map<string, OptionValue>,
  name: string,
  value: string | boolean,
): void {
  const current = options.get(name);
  if (current === undefined) {
    options.set(name, value);
    return;
  }

  if (typeof current === "boolean" || typeof value === "boolean") {
    options.set(name, value);
    return;
  }

  options.set(name, typeof current === "string" ? [current, value] : [...current, value]);
}

function validateOptionName(name: string): void {
  if (!/^[a-z][a-z0-9-]*$/u.test(name)) {
    throw new AlriError(`Invalid option name: --${name}`, {
      code: "invalidArguments",
      exitCode: 2,
    });
  }
}

function toCamelCase(value: string): string {
  return value.replace(/-([a-z0-9])/gu, (_, character: string) =>
    character.toUpperCase(),
  );
}

function nextTokenAcceptsValue(value: string | undefined): value is string {
  return value !== undefined && !value.startsWith("-");
}

function toKebabCase(value: string): string {
  return value.replace(/[A-Z]/gu, (character) => `-${character.toLowerCase()}`);
}
