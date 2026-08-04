export type ProgressStage =
  | "resolve"
  | "download"
  | "extract"
  | "verify"
  | "activate";

export interface ProgressEvent {
  readonly stage: ProgressStage;
  readonly message: string;
  readonly completedBytes?: number;
  readonly totalBytes?: number;
}

export type ProgressReporter = (event: ProgressEvent) => void;

export const silentProgressReporter: ProgressReporter = () => {};
