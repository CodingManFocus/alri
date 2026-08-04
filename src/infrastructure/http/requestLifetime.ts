export class RequestLifetime {
  private readonly controller = new AbortController();
  private readonly externalSignal: AbortSignal | undefined;
  private readonly timeout: ReturnType<typeof setTimeout> | undefined;
  private didTimeOutValue = false;

  public constructor(
    externalSignal: AbortSignal | undefined,
    public readonly timeoutMs: number,
  ) {
    this.externalSignal = externalSignal;

    if (externalSignal?.aborted) {
      this.controller.abort(externalSignal.reason);
    } else {
      externalSignal?.addEventListener("abort", this.handleExternalAbort, {
        once: true,
      });
    }

    if (timeoutMs > 0) {
      this.timeout = setTimeout(() => {
        this.didTimeOutValue = true;
        this.controller.abort(
          new Error(`HTTP operation timed out after ${timeoutMs} ms.`),
        );
      }, timeoutMs);
      this.timeout.unref();
    }
  }

  public get signal(): AbortSignal {
    return this.controller.signal;
  }

  public get didTimeOut(): boolean {
    return this.didTimeOutValue;
  }

  public dispose(): void {
    if (this.timeout !== undefined) {
      clearTimeout(this.timeout);
    }

    this.externalSignal?.removeEventListener(
      "abort",
      this.handleExternalAbort,
    );
  }

  private readonly handleExternalAbort = (): void => {
    this.controller.abort(this.externalSignal?.reason);
  };
}
