import { AlriError } from "../domain/errors.js";
import { listRuntimeDescriptors } from "../runtime/runtimeCatalog.js";
import { packageVersion } from "../version.js";
import type { CliArguments } from "../cli/argumentParser.js";
import { rootHelp } from "../cli/help.js";
import type { CliOutput } from "../cli/output.js";

export class CliApplication {
  public constructor(private readonly output: CliOutput) {}

  public async run(arguments_: CliArguments): Promise<void> {
    const command = arguments_.positionals[0];
    if (
      command === "version" ||
      arguments_.getBoolean("version")
    ) {
      this.output.line(packageVersion);
      return;
    }

    if (
      command === undefined ||
      command === "help" ||
      arguments_.getBoolean("help")
    ) {
      this.output.line(rootHelp.trimEnd());
      return;
    }

    if (command === "runtimes") {
      this.listRuntimes();
      return;
    }

    throw new AlriError(`Unknown command: ${command}`, {
      code: "invalidArguments",
      exitCode: 2,
      hint: "Run alri --help to see available commands.",
    });
  }

  private listRuntimes(): void {
    const runtimes = listRuntimeDescriptors();
    this.output.data({
      runtimes: runtimes.map((runtime) => ({
        name: runtime.name,
        supportLevel: runtime.supportLevel,
        platforms: runtime.supportedPlatforms,
        defaultBackend: runtime.defaultBackend,
        description: runtime.description,
      })),
    });
  }
}
