import type { CommandResult, CommandSpec } from "../../domain/process.js";

interface ProbeCommandRunner {
  run(
    command: CommandSpec,
    options?: { readonly timeoutMilliseconds?: number },
  ): Promise<CommandResult>;
}

export interface CommandProbeResult {
  readonly executable: string;
  readonly available: boolean;
  readonly versionOutput?: string;
}

export class CommandProbe {
  public constructor(private readonly commandRunner: ProbeCommandRunner) {}

  public async probe(
    executable: string,
    arguments_: readonly string[] = ["--version"],
  ): Promise<CommandProbeResult> {
    try {
      const result = await this.commandRunner.run(
        { executablePath: executable, arguments: arguments_ },
        { timeoutMilliseconds: 5_000 },
      );
      const versionOutput = `${result.stdout}\n${result.stderr}`
        .trim()
        .split(/\r?\n/u)[0]
        ?.trim();
      return {
        executable,
        available: result.exitCode === 0,
        ...(versionOutput ? { versionOutput } : {}),
      };
    } catch {
      return { executable, available: false };
    }
  }
}

