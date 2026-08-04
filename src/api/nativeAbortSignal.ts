import type { AlriAbortSignal } from "./platformTypes.js";

export function toNativeAbortSignal(signal: AlriAbortSignal): AbortSignal {
  return signal as unknown as AbortSignal;
}
