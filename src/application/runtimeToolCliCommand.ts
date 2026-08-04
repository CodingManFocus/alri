import type { CliArguments } from "../cli/argumentParser.js";
import { runHelp } from "../cli/help.js";
import type { CliOutput } from "../cli/output.js";
import { AlriError } from "../domain/errors.js";
import type { ForegroundProcess } from "../infrastructure/process/foregroundProcess.js";
import type { RuntimeInstallationStore } from "../infrastructure/runtimeInstallationStore.js";
import {
  createLlamaCppToolCommand,
  listLlamaCppTools,
} from "../runtime/llamaCpp/llamaCppToolCommand.js";

type ProcessStarter = Pick<ForegroundProcess, "start">;
type InstallationSelector = Pick<RuntimeInstallationStore, "getSelected">;

export class RuntimeToolCliCommand {
  public constructor(
    private readonly output: CliOutput,
    private readonly installationStore: InstallationSelector,
    private readonly processStarter: ProcessStarter,
  ) {}

  public async run(arguments_: CliArguments): Promise<void> {
    if (arguments_.getBoolean("help")) {
      this.output.line(runHelp.trimEnd());
      return;
    }
    arguments_.assertOnlyOptions(["help", "json", "version"]);
    const runtime = arguments_.positionals[1];
    if (runtime !== "llama.cpp") {
      throw new AlriError(
        runtime === undefined
          ? "A runtime name is required."
          : `Raw tool execution is not available for ${runtime}.`,
        {
          code: runtime === undefined ? "invalidArguments" : "unsupportedRuntime",
          exitCode: 2,
          hint: "Use: alri run llama.cpp [tool] -- [arguments]",
        },
      );
    }
    if (arguments_.positionals.length > 3) {
      throw invalidArguments(
        "Tool arguments must appear after -- so ALRI cannot reinterpret them.",
      );
    }
    const installation = await this.installationStore.getSelected("llama.cpp");
    if (installation === undefined) {
      throw new AlriError("No selected llama.cpp installation was found.", {
        code: "runtimeNotInstalled",
        hint: "Run alri install llama.cpp first.",
      });
    }

    const tool = arguments_.positionals[2];
    if (tool === undefined) {
      if (arguments_.passthrough.length > 0) {
        throw invalidArguments("A llama.cpp tool name is required before --.");
      }
      const tools = listLlamaCppTools(installation.manifest);
      if (this.output.isJson) {
        this.output.data({ tools, manifest: installation.manifest });
        return;
      }
      for (const installedTool of tools) {
        this.output.line(installedTool);
      }
      return;
    }
    if (this.output.isJson) {
      throw invalidArguments(
        "--json cannot wrap arbitrary upstream llama.cpp tool output.",
      );
    }
    const command = createLlamaCppToolCommand({
      manifest: installation.manifest,
      installationDirectory: installation.directory,
      tool,
      arguments: arguments_.passthrough,
    });
    const exit = await this.processStarter.start(command).exit;
    if (exit.exitCode !== null && exit.exitCode !== 0) {
      throw new AlriError(
        `llama.cpp ${tool} exited with code ${exit.exitCode}.`,
        {
          code: "unexpected",
          exitCode: exit.exitCode >= 1 && exit.exitCode <= 255 ? exit.exitCode : 1,
        },
      );
    }
    if (
      exit.signal !== null &&
      exit.signal !== "SIGINT" &&
      exit.signal !== "SIGTERM"
    ) {
      throw new AlriError(`llama.cpp ${tool} was terminated by ${exit.signal}.`, {
        code: "unexpected",
      });
    }
  }
}

function invalidArguments(message: string): AlriError {
  return new AlriError(message, {
    code: "invalidArguments",
    exitCode: 2,
    hint: "Run alri run --help for usage.",
  });
}
