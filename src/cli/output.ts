import { alriBanner, paint, styleHelp, type CliTone } from "./style.js";

export interface OutputOptions {
  readonly json: boolean;
  readonly stdout?: NodeJS.WriteStream;
  readonly stderr?: NodeJS.WriteStream;
  readonly color?: boolean;
  readonly interactive?: boolean;
  readonly environment?: NodeJS.ProcessEnv;
}

export class CliOutput {
  private readonly json: boolean;
  private readonly stdout: NodeJS.WriteStream;
  private readonly stderr: NodeJS.WriteStream;
  private readonly stdoutInteractive: boolean;
  private readonly stdoutColor: boolean;
  private readonly stderrColor: boolean;

  public constructor(options: OutputOptions) {
    this.json = options.json;
    this.stdout = options.stdout ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
    const environment = options.environment ?? process.env;
    this.stdoutInteractive =
      options.interactive ?? this.stdout.isTTY === true;
    const stderrInteractive =
      options.interactive ?? this.stderr.isTTY === true;
    const colorAllowed =
      options.color ??
      (!Object.hasOwn(environment, "NO_COLOR") && environment.TERM !== "dumb");
    this.stdoutColor = !this.json && this.stdoutInteractive && colorAllowed;
    this.stderrColor = !this.json && stderrInteractive && colorAllowed;
  }

  public get isJson(): boolean {
    return this.json;
  }

  public line(message = ""): void {
    this.stdout.write(`${message}\n`);
  }

  public help(message: string): void {
    this.line(styleHelp(message, this.stdoutColor));
  }

  public banner(): void {
    if (this.json || !this.stdoutInteractive) {
      return;
    }
    this.line(this.format(alriBanner, "brand"));
    this.line();
  }

  public format(
    message: string,
    tone: CliTone,
    target: "stdout" | "stderr" = "stdout",
  ): string {
    return paint(
      message,
      tone,
      target === "stdout" ? this.stdoutColor : this.stderrColor,
    );
  }

  public success(message: string, data?: Readonly<Record<string, unknown>>): void {
    if (this.json) {
      this.writeJson({ ok: true, message, ...data });
      return;
    }

    this.line(this.format(message, "success"));
  }

  public warning(message: string): void {
    if (this.json) {
      this.writeJson({ level: "warning", message });
      return;
    }

    this.stderr.write(
      `${this.format("warning:", "warning", "stderr")} ${message}\n`,
    );
  }

  public progress(message: string): void {
    if (!this.json) {
      this.stderr.write(`${this.format(message, "info", "stderr")}\n`);
    }
  }

  public failure(
    message: string,
    code: string,
    hint?: string,
  ): void {
    if (this.json) {
      this.writeJson({ ok: false, error: { code, message, hint } }, true);
      return;
    }

    this.stderr.write(
      `${this.format("error:", "error", "stderr")} ${message}\n`,
    );
    if (hint) {
      this.stderr.write(
        `${this.format("hint:", "info", "stderr")} ${hint}\n`,
      );
    }
  }

  public data(value: unknown): void {
    this.writeJson(value);
  }

  private writeJson(value: unknown, toStderr = false): void {
    const stream = toStderr ? this.stderr : this.stdout;
    stream.write(`${JSON.stringify(value, null, 2)}\n`);
  }
}
