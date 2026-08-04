import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import { TextDecoder } from "node:util";
import { createGunzip } from "node:zlib";

import { archiveInvalid } from "./archiveError.js";
import type { SafeArchiveFileSystem } from "./safeArchiveFileSystem.js";

const tarBlockSize = 512;
const maximumMetadataSize = 1024 * 1024;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

interface TarHeader {
  readonly entryPath: string;
  readonly linkTarget: string;
  readonly mode: number;
  readonly size: number;
  readonly type: string;
}

interface PendingTarMetadata {
  longLinkTarget?: string;
  longPath?: string;
  pax?: ReadonlyMap<string, string>;
}

export async function extractTarGzip(
  archivePath: string,
  destination: SafeArchiveFileSystem,
): Promise<void> {
  const archiveStream = createReadStream(archivePath);
  const gunzipStream = createGunzip();
  archiveStream.on("error", (error) => {
    gunzipStream.destroy(error);
  });
  archiveStream.pipe(gunzipStream);

  try {
    const reader = new AsyncByteReader(gunzipStream);
    await extractTarEntries(reader, destination);
  } finally {
    archiveStream.destroy();
    gunzipStream.destroy();
  }
}

async function extractTarEntries(
  reader: AsyncByteReader,
  destination: SafeArchiveFileSystem,
): Promise<void> {
  const globalPax = new Map<string, string>();
  const pending: PendingTarMetadata = {};

  while (true) {
    const headerBlock = await reader.readExactlyOrNull(tarBlockSize);
    if (headerBlock === null) {
      throw archiveInvalid("TAR archive is missing its end marker");
    }

    if (isZeroBlock(headerBlock)) {
      const secondEndBlock = await reader.readExactlyOrNull(tarBlockSize);
      if (secondEndBlock === null || !isZeroBlock(secondEndBlock)) {
        throw archiveInvalid("TAR archive has an incomplete end marker");
      }

      await reader.assertRemainingBytesAreZero();
      return;
    }

    const header = parseTarHeader(headerBlock);
    if (header.type === "x" || header.type === "g") {
      const payload = await readMetadataPayload(reader, header.size);
      const attributes = parsePaxAttributes(payload);
      if (header.type === "g") {
        applyPaxAttributes(globalPax, attributes);
      } else {
        pending.pax = attributes;
      }
      await consumeTarPadding(reader, header.size);
      continue;
    }

    if (header.type === "L" || header.type === "K") {
      const payload = await readMetadataPayload(reader, header.size);
      const value = decodeLongMetadata(payload);
      if (header.type === "L") {
        pending.longPath = value;
      } else {
        pending.longLinkTarget = value;
      }
      await consumeTarPadding(reader, header.size);
      continue;
    }

    const attributes = new Map(globalPax);
    if (pending.pax !== undefined) {
      applyPaxAttributes(attributes, pending.pax);
    }

    const entryPath =
      attributes.get("path") ?? pending.longPath ?? header.entryPath;
    const linkTarget =
      attributes.get("linkpath") ?? pending.longLinkTarget ?? header.linkTarget;
    const entrySize = readPaxSize(attributes.get("size"), header.size);
    const entryMode = readPaxMode(attributes.get("SCHILY.mode"), header.mode);
    clearPendingMetadata(pending);

    switch (header.type) {
      case "":
      case "0":
        await destination.writeFile(entryPath, entryMode, async (writeChunk) => {
          await reader.consume(entrySize, writeChunk);
        });
        await consumeTarPadding(reader, entrySize);
        break;
      case "2":
        assertMetadataEntryHasNoPayload(entryPath, entrySize, "symbolic link");
        await destination.createSymbolicLink(entryPath, linkTarget);
        break;
      case "5":
        assertMetadataEntryHasNoPayload(entryPath, entrySize, "directory");
        await destination.createDirectory(entryPath, entryMode);
        break;
      default:
        throw archiveInvalid(
          `TAR archive contains an unsupported entry type ${JSON.stringify(header.type)}: ${entryPath}`,
        );
    }
  }
}

function parseTarHeader(block: Buffer): TarHeader {
  const storedChecksum = parseTarNumber(block.subarray(148, 156), "checksum");
  const unsignedChecksum = calculateTarChecksum(block, false);
  const signedChecksum = calculateTarChecksum(block, true);
  if (storedChecksum !== unsignedChecksum && storedChecksum !== signedChecksum) {
    throw archiveInvalid("TAR header checksum does not match");
  }

  const name = decodeTarField(block.subarray(0, 100), "entry name");
  const prefix = decodeTarField(block.subarray(345, 500), "entry prefix");
  const entryPath = prefix.length === 0 ? name : `${prefix}/${name}`;
  const typeByte = block[156] ?? 0;

  return {
    entryPath,
    linkTarget: decodeTarField(block.subarray(157, 257), "link target"),
    mode: parseTarNumber(block.subarray(100, 108), "mode"),
    size: parseTarNumber(block.subarray(124, 136), "size"),
    type: typeByte === 0 ? "" : String.fromCharCode(typeByte),
  };
}

function calculateTarChecksum(block: Buffer, signed: boolean): number {
  let checksum = 0;
  for (let index = 0; index < block.length; index += 1) {
    const byte = index >= 148 && index < 156 ? 0x20 : (block[index] ?? 0);
    checksum += signed && byte >= 0x80 ? byte - 0x100 : byte;
  }
  return checksum;
}

function parseTarNumber(field: Uint8Array, label: string): number {
  const firstByte = field[0] ?? 0;
  if ((firstByte & 0x80) !== 0) {
    return parseBase256Number(field, label);
  }

  const text = Buffer.from(field)
    .toString("ascii")
    .replace(/^[\0 ]+|[\0 ]+$/gu, "");
  if (text.length === 0) {
    return 0;
  }

  if (!/^[0-7]+$/u.test(text)) {
    throw archiveInvalid(`TAR ${label} is not an octal number`);
  }

  return toSafeNumber(BigInt(`0o${text}`), `TAR ${label}`);
}

function parseBase256Number(field: Uint8Array, label: string): number {
  let value = BigInt((field[0] ?? 0) & 0x7f);
  for (let index = 1; index < field.length; index += 1) {
    value = (value << 8n) | BigInt(field[index] ?? 0);
  }

  const valueBits = BigInt(field.length * 8 - 1);
  if (((field[0] ?? 0) & 0x40) !== 0) {
    value -= 1n << valueBits;
  }

  if (value < 0n) {
    throw archiveInvalid(`TAR ${label} cannot be negative`);
  }

  return toSafeNumber(value, `TAR ${label}`);
}

function toSafeNumber(value: bigint, label: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw archiveInvalid(`${label} exceeds the supported size`);
  }
  return Number(value);
}

function decodeTarField(field: Uint8Array, label: string): string {
  const nulIndex = field.indexOf(0);
  const value = nulIndex === -1 ? field : field.subarray(0, nulIndex);
  return decodeUtf8(value, `TAR ${label} is not valid UTF-8`);
}

async function readMetadataPayload(
  reader: AsyncByteReader,
  size: number,
): Promise<Buffer> {
  if (size > maximumMetadataSize) {
    throw archiveInvalid("TAR metadata entry is unreasonably large");
  }
  return reader.readExactly(size);
}

function parsePaxAttributes(payload: Uint8Array): ReadonlyMap<string, string> {
  const attributes = new Map<string, string>();
  let offset = 0;
  while (offset < payload.byteLength) {
    const spaceIndex = payload.indexOf(0x20, offset);
    if (spaceIndex === -1) {
      throw archiveInvalid("TAR PAX record has no length delimiter");
    }

    const lengthText = Buffer.from(payload.subarray(offset, spaceIndex)).toString(
      "ascii",
    );
    if (!/^[1-9][0-9]*$/u.test(lengthText)) {
      throw archiveInvalid("TAR PAX record has an invalid length");
    }

    const recordLength = Number(lengthText);
    const recordEnd = offset + recordLength;
    if (
      !Number.isSafeInteger(recordLength) ||
      recordEnd > payload.byteLength ||
      recordLength <= spaceIndex - offset + 2 ||
      payload[recordEnd - 1] !== 0x0a
    ) {
      throw archiveInvalid("TAR PAX record length does not match its payload");
    }

    const record = payload.subarray(spaceIndex + 1, recordEnd - 1);
    const equalsIndex = record.indexOf(0x3d);
    if (equalsIndex <= 0) {
      throw archiveInvalid("TAR PAX record has no attribute delimiter");
    }

    const key = decodeUtf8(
      record.subarray(0, equalsIndex),
      "TAR PAX attribute name is not valid UTF-8",
    );
    const value = decodeUtf8(
      record.subarray(equalsIndex + 1),
      "TAR PAX attribute value is not valid UTF-8",
    );
    attributes.set(key, value);
    offset = recordEnd;
  }

  return attributes;
}

function applyPaxAttributes(
  destination: Map<string, string>,
  attributes: ReadonlyMap<string, string>,
): void {
  for (const [key, value] of attributes) {
    if (value.length === 0) {
      destination.delete(key);
    } else {
      destination.set(key, value);
    }
  }
}

function readPaxSize(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!/^(0|[1-9][0-9]*)$/u.test(value)) {
    throw archiveInvalid("TAR PAX size is invalid");
  }
  return toSafeNumber(BigInt(value), "TAR PAX size");
}

function readPaxMode(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!/^[0-7]+$/u.test(value)) {
    throw archiveInvalid("TAR PAX mode is invalid");
  }
  return toSafeNumber(BigInt(`0o${value}`), "TAR PAX mode");
}

function decodeLongMetadata(payload: Uint8Array): string {
  let end = payload.byteLength;
  while (end > 0 && (payload[end - 1] === 0 || payload[end - 1] === 0x0a)) {
    end -= 1;
  }
  return decodeUtf8(
    payload.subarray(0, end),
    "TAR GNU long-name metadata is not valid UTF-8",
  );
}

function decodeUtf8(value: Uint8Array, errorMessage: string): string {
  try {
    return utf8Decoder.decode(value);
  } catch (error) {
    throw archiveInvalid(errorMessage, error);
  }
}

function clearPendingMetadata(pending: PendingTarMetadata): void {
  delete pending.longLinkTarget;
  delete pending.longPath;
  delete pending.pax;
}

function assertMetadataEntryHasNoPayload(
  entryPath: string,
  size: number,
  type: string,
): void {
  if (size !== 0) {
    throw archiveInvalid(
      `TAR ${type} entry unexpectedly has a payload: ${entryPath}`,
    );
  }
}

async function consumeTarPadding(
  reader: AsyncByteReader,
  size: number,
): Promise<void> {
  const paddingSize = (tarBlockSize - (size % tarBlockSize)) % tarBlockSize;
  await reader.consume(paddingSize, async () => undefined);
}

function isZeroBlock(block: Uint8Array): boolean {
  return block.every((byte) => byte === 0);
}

class AsyncByteReader {
  readonly #iterator: AsyncIterator<unknown>;
  #currentChunk: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  #currentOffset = 0;
  #ended = false;

  public constructor(stream: Readable) {
    this.#iterator = stream[Symbol.asyncIterator]();
  }

  public async readExactly(length: number): Promise<Buffer> {
    const value = await this.readExactlyOrNull(length);
    if (value === null) {
      throw archiveInvalid("Archive ended unexpectedly");
    }
    return value;
  }

  public async readExactlyOrNull(length: number): Promise<Buffer | null> {
    if (length === 0) {
      return Buffer.alloc(0);
    }

    const output = Buffer.allocUnsafe(length);
    let outputOffset = 0;
    while (outputOffset < length) {
      const chunk = await this.#takeChunk(length - outputOffset);
      if (chunk === null) {
        if (outputOffset === 0) {
          return null;
        }
        throw archiveInvalid("Archive ended in the middle of a record");
      }

      chunk.copy(output, outputOffset);
      outputOffset += chunk.byteLength;
    }
    return output;
  }

  public async consume(
    length: number,
    consumeChunk: (chunk: Buffer) => Promise<void>,
  ): Promise<void> {
    let remaining = length;
    while (remaining > 0) {
      const chunk = await this.#takeChunk(remaining);
      if (chunk === null) {
        throw archiveInvalid("Archive ended in the middle of an entry");
      }
      await consumeChunk(chunk);
      remaining -= chunk.byteLength;
    }
  }

  public async assertRemainingBytesAreZero(): Promise<void> {
    while (true) {
      const chunk = await this.#takeChunk(Number.MAX_SAFE_INTEGER);
      if (chunk === null) {
        return;
      }
      if (!isZeroBlock(chunk)) {
        throw archiveInvalid("TAR archive has data after its end marker");
      }
    }
  }

  async #takeChunk(maximumLength: number): Promise<Buffer | null> {
    while (this.#currentOffset >= this.#currentChunk.byteLength) {
      if (this.#ended) {
        return null;
      }

      const result = await this.#iterator.next();
      if (result.done === true) {
        this.#ended = true;
        return null;
      }

      if (!(result.value instanceof Uint8Array)) {
        throw archiveInvalid("Archive stream produced a non-binary chunk");
      }

      this.#currentChunk = Buffer.from(
        result.value.buffer,
        result.value.byteOffset,
        result.value.byteLength,
      );
      this.#currentOffset = 0;
    }

    const endOffset = Math.min(
      this.#currentChunk.byteLength,
      this.#currentOffset + maximumLength,
    );
    const chunk = this.#currentChunk.subarray(this.#currentOffset, endOffset);
    this.#currentOffset = endOffset;
    return chunk;
  }
}
