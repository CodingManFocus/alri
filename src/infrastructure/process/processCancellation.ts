import { AlriError } from "../../domain/errors.js";

export interface CancellationSignalSource {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  removeListener(signal: NodeJS.Signals, listener: () => void): unknown;
}

export interface ProcessCancellationOptions {
  readonly signalSource?: CancellationSignalSource;
}

const cancellationSignals = ["SIGINT", "SIGTERM"] as const;

export async function withProcessCancellation<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: ProcessCancellationOptions = {},
): Promise<T> {
  const signalSource = options.signalSource ?? process;
  const controller = new AbortController();
  const listeners = new Map<NodeJS.Signals, () => void>();
  const removeListeners = (): void => {
    for (const [signal, listener] of listeners) {
      signalSource.removeListener(signal, listener);
    }
    listeners.clear();
  };

  for (const signal of cancellationSignals) {
    const listener = (): void => {
      if (controller.signal.aborted) {
        return;
      }
      removeListeners();
      controller.abort(cancellationError(signal));
    };
    listeners.set(signal, listener);
    signalSource.on(signal, listener);
  }

  try {
    return await operation(controller.signal);
  } finally {
    removeListeners();
  }
}

function cancellationError(signal: NodeJS.Signals): AlriError {
  return new AlriError(`Operation cancelled by ${signal}.`, {
    code: "cancelled",
    exitCode: signal === "SIGINT" ? 130 : 143,
  });
}
