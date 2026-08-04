export interface OutputOptions {
  readonly json: boolean;
  readonly stdout?: NodeJS.WriteStream;
  readonly stderr?: NodeJS.WriteStream;
}

export class CliOutput {
  private readonly json: boolean;
  private readonly stdout: NodeJS.WriteStream;
  private readonly stderr: NodeJS.WriteStream;

  public constructor(options: OutputOptions) {
    this.json = options.json;
    this.stdout = options.stdout ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
  }

  public get isJson(): boolean {
    return this.json;
  }

  public line(message = ""): void {
    this.stdout.write(`${message}\n`);
  }

  public success(message: string, data?: Readonly<Record<string, unknown>>): void {
    if (this.json) {
      this.writeJson({ ok: true, message, ...data });
      return;
    }

    this.line(message);
  }

  public warning(message: string): void {
    if (this.json) {
      this.writeJson({ level: "warning", message });
      return;
    }

    this.stderr.write(`warning: ${message}\n`);
  }

  public progress(message: string): void {
    if (!this.json) {
      this.stderr.write(`${message}\n`);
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

    this.stderr.write(`error: ${message}\n`);
    if (hint) {
      this.stderr.write(`hint: ${hint}\n`);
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
