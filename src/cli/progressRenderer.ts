import type { ProgressEvent } from "../domain/progress.js";
import type { CliOutput } from "./output.js";

export interface ProgressRendererOptions {
  readonly minimumByteStep?: number;
  readonly minimumTimeStepMilliseconds?: number;
  readonly now?: () => number;
}

export class ProgressRenderer {
  private readonly minimumByteStep: number;
  private readonly minimumTimeStepMilliseconds: number;
  private readonly now: () => number;
  private lastCompletedBytes = 0;
  private lastPrintedAt = 0;
  private lastMessage: string | undefined;

  public constructor(
    private readonly output: CliOutput,
    options: ProgressRendererOptions = {},
  ) {
    this.minimumByteStep = options.minimumByteStep ?? 4 * 1024 * 1024;
    this.minimumTimeStepMilliseconds =
      options.minimumTimeStepMilliseconds ?? 1_000;
    this.now = options.now ?? Date.now;
  }

  public report(event: ProgressEvent): void {
    if (event.completedBytes === undefined) {
      this.output.progress(event.message);
      this.reset(event.message);
      return;
    }

    const currentTime = this.now();
    const isNewMessage = event.message !== this.lastMessage;
    const isComplete =
      event.totalBytes !== undefined &&
      event.completedBytes >= event.totalBytes;
    const advancedEnough =
      event.completedBytes - this.lastCompletedBytes >= this.minimumByteStep;
    const waitedEnough =
      currentTime - this.lastPrintedAt >= this.minimumTimeStepMilliseconds;
    if (
      !isNewMessage &&
      event.completedBytes !== 0 &&
      !isComplete &&
      !advancedEnough &&
      !waitedEnough
    ) {
      return;
    }

    const total =
      event.totalBytes === undefined ? "?" : formatBytes(event.totalBytes);
    this.output.progress(
      `${event.message} ${formatBytes(event.completedBytes)} / ${total}`,
    );
    this.lastMessage = event.message;
    this.lastCompletedBytes = event.completedBytes;
    this.lastPrintedAt = currentTime;
  }

  private reset(message: string): void {
    this.lastMessage = message;
    this.lastCompletedBytes = 0;
    this.lastPrintedAt = this.now();
  }
}

function formatBytes(byteLength: number): string {
  if (byteLength < 1024) {
    return `${byteLength} B`;
  }
  if (byteLength < 1024 * 1024) {
    return `${(byteLength / 1024).toFixed(1)} KiB`;
  }
  return `${(byteLength / (1024 * 1024)).toFixed(1)} MiB`;
}
