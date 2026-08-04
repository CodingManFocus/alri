import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

export async function calculateFileSha256(
  filePath: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const hash = createHash("sha256");
  const stream = createReadStream(filePath, {
    ...(signal === undefined ? {} : { signal }),
  });

  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      hash.update(chunk);
    }
    signal?.throwIfAborted();
    return hash.digest("hex");
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}
