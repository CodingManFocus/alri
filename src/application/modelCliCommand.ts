import { AlriError } from "../domain/errors.js";
import type { ModelManager } from "./modelManager.js";
import type { CliArguments } from "../cli/argumentParser.js";
import { modelsHelp } from "../cli/help.js";
import type { CliOutput } from "../cli/output.js";
import { ProgressRenderer } from "../cli/progressRenderer.js";
import { withProcessCancellation } from "../infrastructure/process/processCancellation.js";

type ModelService = Pick<ModelManager, "list" | "register" | "resolve">;

export class ModelCliCommand {
  private readonly progressRenderer: ProgressRenderer;

  public constructor(
    private readonly output: CliOutput,
    private readonly modelService: ModelService,
  ) {
    this.progressRenderer = new ProgressRenderer(output);
  }

  public async run(arguments_: CliArguments): Promise<void> {
    const subcommand = arguments_.positionals[1];
    if (
      subcommand === undefined ||
      subcommand === "help" ||
      arguments_.getBoolean("help")
    ) {
      this.output.help(modelsHelp.trimEnd());
      return;
    }

    if (subcommand === "list") {
      await this.list(arguments_);
      return;
    }
    if (subcommand === "add" || subcommand === "register") {
      await this.register(arguments_);
      return;
    }
    if (subcommand === "resolve") {
      await this.resolve(arguments_);
      return;
    }

    throw invalidArguments(`Unknown models command: ${subcommand}`);
  }

  private async list(arguments_: CliArguments): Promise<void> {
    arguments_.assertOnlyOptions(["help", "json", "version"]);
    assertNoPassthrough(arguments_, "models list");
    assertPositionals(arguments_, 2);
    const models = await this.modelService.list();
    if (this.output.isJson) {
      this.output.data({ models });
      return;
    }
    if (models.length === 0) {
      this.output.line("No registered models.");
      return;
    }
    for (const model of models) {
      const storage = model.managed ? "managed" : "external";
      this.output.line(
        `${this.output.format(model.name.padEnd(24), "info")} ${formatBytes(
          model.byteLength,
        ).padStart(10)}  ${this.output.format(
          storage,
          model.managed ? "success" : "muted",
        )}  ${model.localPath}`,
      );
    }
  }

  private async register(arguments_: CliArguments): Promise<void> {
    arguments_.assertOnlyOptions([
      "copy",
      "force",
      "help",
      "json",
      "sha256",
      "version",
    ]);
    assertNoPassthrough(arguments_, "models add");
    assertPositionals(arguments_, 4);
    const name = requirePositional(arguments_, 2, "A model name is required.");
    const reference = requirePositional(
      arguments_,
      3,
      "A local path, HTTP(S) URL, Hugging Face shortcut, or hf:// reference is required.",
    );
    const record = await withProcessCancellation(async (signal) =>
      this.modelService.register({
        name,
        reference,
        copy: arguments_.getBoolean("copy"),
        force: arguments_.getBoolean("force"),
        ...optionalSha256(arguments_),
        signal,
        onProgress: (progress) => {
          this.progressRenderer.report({
            stage: "download",
            message: `Downloading model ${name}.`,
            completedBytes: progress.downloadedBytes,
            ...(progress.totalBytes === undefined
              ? {}
              : { totalBytes: progress.totalBytes }),
          });
        },
      }),
    );

    if (this.output.isJson) {
      this.output.data({ registered: true, model: record });
      return;
    }
    this.output.success(`Registered model ${record.name}.`);
    this.output.line(record.localPath);
  }

  private async resolve(arguments_: CliArguments): Promise<void> {
    arguments_.assertOnlyOptions(["help", "json", "sha256", "version"]);
    assertNoPassthrough(arguments_, "models resolve");
    assertPositionals(arguments_, 3);
    const reference = requirePositional(
      arguments_,
      2,
      "A model name, local path, HTTP(S) URL, Hugging Face shortcut, or hf:// reference is required.",
    );
    const resolved = await withProcessCancellation(async (signal) =>
      this.modelService.resolve(reference, {
        ...optionalSha256(arguments_),
        signal,
        onProgress: (progress) => {
          this.progressRenderer.report({
            stage: "download",
            message: "Downloading model.",
            completedBytes: progress.downloadedBytes,
            ...(progress.totalBytes === undefined
              ? {}
              : { totalBytes: progress.totalBytes }),
          });
        },
      }),
    );

    if (this.output.isJson) {
      this.output.data({ resolved: true, model: resolved });
      return;
    }
    this.output.line(resolved.localPath);
  }
}

function optionalSha256(
  arguments_: CliArguments,
): { readonly expectedSha256?: string } {
  const expectedSha256 = arguments_.getString("sha256");
  return expectedSha256 === undefined ? {} : { expectedSha256 };
}

function requirePositional(
  arguments_: CliArguments,
  index: number,
  message: string,
): string {
  const value = arguments_.positionals[index];
  if (value === undefined) {
    throw invalidArguments(message);
  }
  return value;
}

function assertPositionals(arguments_: CliArguments, expected: number): void {
  if (arguments_.positionals.length > expected) {
    throw invalidArguments(
      `Unexpected argument: ${arguments_.positionals.slice(expected).join(" ")}`,
    );
  }
}

function assertNoPassthrough(
  arguments_: CliArguments,
  command: string,
): void {
  if (arguments_.passthrough.length > 0) {
    throw invalidArguments(`${command} does not accept arguments after --.`);
  }
}

function formatBytes(byteLength: number): string {
  if (byteLength < 1024) {
    return `${byteLength} B`;
  }
  if (byteLength < 1024 * 1024) {
    return `${(byteLength / 1024).toFixed(1)} KiB`;
  }
  if (byteLength < 1024 * 1024 * 1024) {
    return `${(byteLength / (1024 * 1024)).toFixed(1)} MiB`;
  }
  return `${(byteLength / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function invalidArguments(message: string): AlriError {
  return new AlriError(message, {
    code: "invalidArguments",
    exitCode: 2,
    hint: "Run alri models --help for usage.",
  });
}
