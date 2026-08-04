import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { TextDecoder } from "node:util";
import { createInflateRaw } from "node:zlib";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

import { archiveInvalid } from "./archiveError.js";
import { normalizeArchiveEntryPath } from "./archivePath.js";
import { Crc32 } from "./crc32.js";
import type { SafeArchiveFileSystem } from "./safeArchiveFileSystem.js";

const endOfCentralDirectorySignature = 0x06054b50;
const centralDirectoryHeaderSignature = 0x02014b50;
const localFileHeaderSignature = 0x04034b50;
const dataDescriptorSignature = 0x08074b50;
const maximumZipCommentLength = 0xffff;
const maximumSymlinkTargetSize = 64 * 1024;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

type ZipEntryKind = "directory" | "file" | "symlink";

interface EndOfCentralDirectory {
  readonly centralDirectoryOffset: number;
  readonly centralDirectorySize: number;
  readonly entryCount: number;
  readonly offset: number;
}

interface ZipEntry {
  readonly compressedSize: number;
  readonly compressionMethod: number;
  readonly crc32: number;
  readonly entryPath: string;
  readonly flags: number;
  readonly kind: ZipEntryKind;
  readonly localHeaderOffset: number;
  readonly mode: number;
  readonly rawName: Buffer;
  readonly uncompressedSize: number;
}

interface PreparedZipEntry extends ZipEntry {
  readonly dataOffset: number;
  readonly spanEnd: number;
}

export async function extractZip(
  archivePath: string,
  destination: SafeArchiveFileSystem,
): Promise<void> {
  const archiveHandle = await open(archivePath, "r");
  try {
    const stats = await archiveHandle.stat();
    if (!stats.isFile() || !Number.isSafeInteger(stats.size)) {
      throw archiveInvalid("ZIP archive is not a regular file of supported size");
    }

    const endRecord = await readEndOfCentralDirectory(
      archiveHandle,
      stats.size,
    );
    const entries = await readCentralDirectory(archiveHandle, endRecord);
    const preparedEntries = await prepareLocalEntries(
      archiveHandle,
      entries,
      endRecord.centralDirectoryOffset,
    );

    for (const entry of preparedEntries) {
      await extractZipEntry(archiveHandle, entry, destination);
    }
  } finally {
    await archiveHandle.close();
  }
}

async function readEndOfCentralDirectory(
  archiveHandle: FileHandle,
  fileSize: number,
): Promise<EndOfCentralDirectory> {
  const tailSize = Math.min(fileSize, 22 + maximumZipCommentLength);
  const tailOffset = fileSize - tailSize;
  const tail = await readAt(archiveHandle, tailOffset, tailSize);

  for (let offset = tail.byteLength - 22; offset >= 0; offset -= 1) {
    if (tail.readUInt32LE(offset) !== endOfCentralDirectorySignature) {
      continue;
    }

    const commentLength = tail.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength !== tail.byteLength) {
      continue;
    }

    const diskNumber = tail.readUInt16LE(offset + 4);
    const centralDirectoryDisk = tail.readUInt16LE(offset + 6);
    const entriesOnDisk = tail.readUInt16LE(offset + 8);
    const entryCount = tail.readUInt16LE(offset + 10);
    const centralDirectorySize = tail.readUInt32LE(offset + 12);
    const centralDirectoryOffset = tail.readUInt32LE(offset + 16);
    if (
      diskNumber !== 0 ||
      centralDirectoryDisk !== 0 ||
      entriesOnDisk !== entryCount
    ) {
      throw archiveInvalid("Multi-disk ZIP archives are not supported");
    }

    if (
      entryCount === 0xffff ||
      centralDirectorySize === 0xffffffff ||
      centralDirectoryOffset === 0xffffffff
    ) {
      throw archiveInvalid("ZIP64 archives are not supported");
    }

    const absoluteOffset = tailOffset + offset;
    if (
      centralDirectoryOffset + centralDirectorySize !== absoluteOffset ||
      centralDirectoryOffset > fileSize
    ) {
      throw archiveInvalid("ZIP central directory has invalid bounds");
    }

    return {
      centralDirectoryOffset,
      centralDirectorySize,
      entryCount,
      offset: absoluteOffset,
    };
  }

  throw archiveInvalid("ZIP end-of-central-directory record is missing");
}

async function readCentralDirectory(
  archiveHandle: FileHandle,
  endRecord: EndOfCentralDirectory,
): Promise<readonly ZipEntry[]> {
  const entries: ZipEntry[] = [];
  const entryPaths = new Set<string>();
  let offset = endRecord.centralDirectoryOffset;
  const centralDirectoryEnd = offset + endRecord.centralDirectorySize;

  for (let index = 0; index < endRecord.entryCount; index += 1) {
    if (offset + 46 > centralDirectoryEnd) {
      throw archiveInvalid("ZIP central directory ends inside an entry header");
    }

    const header = await readAt(archiveHandle, offset, 46);
    if (header.readUInt32LE(0) !== centralDirectoryHeaderSignature) {
      throw archiveInvalid("ZIP central directory entry has an invalid signature");
    }

    const nameLength = header.readUInt16LE(28);
    const extraLength = header.readUInt16LE(30);
    const commentLength = header.readUInt16LE(32);
    const variableLength = nameLength + extraLength + commentLength;
    if (offset + 46 + variableLength > centralDirectoryEnd) {
      throw archiveInvalid("ZIP central directory entry exceeds its bounds");
    }

    const variableFields = await readAt(
      archiveHandle,
      offset + 46,
      variableLength,
    );
    const rawName = Buffer.from(variableFields.subarray(0, nameLength));
    const flags = header.readUInt16LE(8);
    const compressionMethod = header.readUInt16LE(10);
    assertSupportedZipFlags(flags);
    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw archiveInvalid(
        `ZIP entry uses unsupported compression method ${compressionMethod}`,
      );
    }

    const compressedSize = header.readUInt32LE(20);
    const uncompressedSize = header.readUInt32LE(24);
    const localHeaderOffset = header.readUInt32LE(42);
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw archiveInvalid("ZIP64 entry fields are not supported");
    }

    if (header.readUInt16LE(34) !== 0) {
      throw archiveInvalid("ZIP entry starts on an unsupported disk");
    }

    const decodedName = decodeZipName(rawName, flags);
    const entryPath = normalizeArchiveEntryPath(decodedName);
    const entryMode = readZipMode(
      header.readUInt16LE(4),
      header.readUInt32LE(38),
      decodedName,
    );
    if (entryPath.length === 0 && entryMode.kind !== "directory") {
      throw archiveInvalid("ZIP archive contains an entry with an empty path");
    }
    if (entryPaths.has(entryPath)) {
      throw archiveInvalid(`ZIP archive contains a duplicate path: ${entryPath}`);
    }
    entryPaths.add(entryPath);

    if (
      entryMode.kind === "directory" &&
      (compressedSize !== 0 ||
        uncompressedSize !== 0 ||
        header.readUInt32LE(16) !== 0)
    ) {
      throw archiveInvalid(`ZIP directory contains file data: ${entryPath}`);
    }

    entries.push({
      compressedSize,
      compressionMethod,
      crc32: header.readUInt32LE(16),
      entryPath,
      flags,
      kind: entryMode.kind,
      localHeaderOffset,
      mode: entryMode.mode,
      rawName,
      uncompressedSize,
    });
    offset += 46 + variableLength;
  }

  if (offset !== centralDirectoryEnd || centralDirectoryEnd !== endRecord.offset) {
    throw archiveInvalid("ZIP central directory size does not match its entries");
  }
  return entries;
}

async function prepareLocalEntries(
  archiveHandle: FileHandle,
  entries: readonly ZipEntry[],
  centralDirectoryOffset: number,
): Promise<readonly PreparedZipEntry[]> {
  const preparedEntries: PreparedZipEntry[] = [];
  for (const entry of entries) {
    if (entry.localHeaderOffset + 30 > centralDirectoryOffset) {
      throw archiveInvalid(`ZIP local header is out of bounds: ${entry.entryPath}`);
    }

    const header = await readAt(archiveHandle, entry.localHeaderOffset, 30);
    if (header.readUInt32LE(0) !== localFileHeaderSignature) {
      throw archiveInvalid(`ZIP local header is invalid: ${entry.entryPath}`);
    }

    const localFlags = header.readUInt16LE(6);
    const localMethod = header.readUInt16LE(8);
    if (localFlags !== entry.flags || localMethod !== entry.compressionMethod) {
      throw archiveInvalid(
        `ZIP local and central headers disagree: ${entry.entryPath}`,
      );
    }
    assertSupportedZipFlags(localFlags);

    const nameLength = header.readUInt16LE(26);
    const extraLength = header.readUInt16LE(28);
    const dataOffset = entry.localHeaderOffset + 30 + nameLength + extraLength;
    const dataEnd = dataOffset + entry.compressedSize;
    if (dataOffset > centralDirectoryOffset || dataEnd > centralDirectoryOffset) {
      throw archiveInvalid(`ZIP entry data is out of bounds: ${entry.entryPath}`);
    }

    const localName = await readAt(
      archiveHandle,
      entry.localHeaderOffset + 30,
      nameLength,
    );
    if (!localName.equals(entry.rawName)) {
      throw archiveInvalid(
        `ZIP local and central entry names disagree: ${entry.entryPath}`,
      );
    }

    const hasDataDescriptor = (localFlags & 0x0008) !== 0;
    if (!hasDataDescriptor) {
      if (
        header.readUInt32LE(14) !== entry.crc32 ||
        header.readUInt32LE(18) !== entry.compressedSize ||
        header.readUInt32LE(22) !== entry.uncompressedSize
      ) {
        throw archiveInvalid(
          `ZIP local entry sizes or CRC disagree: ${entry.entryPath}`,
        );
      }
    } else {
      assertOptionalLocalValue(header.readUInt32LE(14), entry.crc32, "CRC");
      assertOptionalLocalValue(
        header.readUInt32LE(18),
        entry.compressedSize,
        "compressed size",
      );
      assertOptionalLocalValue(
        header.readUInt32LE(22),
        entry.uncompressedSize,
        "uncompressed size",
      );
    }

    const descriptorSize = hasDataDescriptor
      ? await readDataDescriptorSize(
          archiveHandle,
          dataEnd,
          centralDirectoryOffset,
          entry,
        )
      : 0;
    preparedEntries.push({
      ...entry,
      dataOffset,
      spanEnd: dataEnd + descriptorSize,
    });
  }

  const entriesByOffset = [...preparedEntries].sort(
    (left, right) => left.localHeaderOffset - right.localHeaderOffset,
  );
  let previousEnd = 0;
  for (const entry of entriesByOffset) {
    if (entry.localHeaderOffset < previousEnd) {
      throw archiveInvalid(`ZIP entries overlap: ${entry.entryPath}`);
    }
    previousEnd = entry.spanEnd;
  }

  return preparedEntries;
}

async function readDataDescriptorSize(
  archiveHandle: FileHandle,
  descriptorOffset: number,
  centralDirectoryOffset: number,
  entry: ZipEntry,
): Promise<number> {
  const available = centralDirectoryOffset - descriptorOffset;
  if (available < 12) {
    throw archiveInvalid(`ZIP data descriptor is truncated: ${entry.entryPath}`);
  }

  const descriptor = await readAt(
    archiveHandle,
    descriptorOffset,
    Math.min(16, available),
  );
  if (
    descriptor.byteLength >= 16 &&
    descriptor.readUInt32LE(0) === dataDescriptorSignature &&
    descriptorMatches(descriptor, 4, entry)
  ) {
    return 16;
  }
  if (descriptorMatches(descriptor, 0, entry)) {
    return 12;
  }

  throw archiveInvalid(`ZIP data descriptor is invalid: ${entry.entryPath}`);
}

function descriptorMatches(
  descriptor: Buffer,
  offset: number,
  entry: ZipEntry,
): boolean {
  return (
    offset + 12 <= descriptor.byteLength &&
    descriptor.readUInt32LE(offset) === entry.crc32 &&
    descriptor.readUInt32LE(offset + 4) === entry.compressedSize &&
    descriptor.readUInt32LE(offset + 8) === entry.uncompressedSize
  );
}

async function extractZipEntry(
  archiveHandle: FileHandle,
  entry: PreparedZipEntry,
  destination: SafeArchiveFileSystem,
): Promise<void> {
  switch (entry.kind) {
    case "directory":
      await destination.createDirectory(entry.entryPath, entry.mode);
      break;
    case "file":
      await destination.writeFile(entry.entryPath, entry.mode, async (writeChunk) => {
        await streamZipEntry(archiveHandle, entry, writeChunk);
      });
      break;
    case "symlink": {
      if (entry.uncompressedSize > maximumSymlinkTargetSize) {
        throw archiveInvalid(
          `ZIP symbolic link target is unreasonably large: ${entry.entryPath}`,
        );
      }
      const chunks: Buffer[] = [];
      await streamZipEntry(archiveHandle, entry, async (chunk) => {
        chunks.push(Buffer.from(chunk));
      });
      const target = decodeUtf8(
        Buffer.concat(chunks),
        `ZIP symbolic link target is not valid UTF-8: ${entry.entryPath}`,
      );
      await destination.createSymbolicLink(entry.entryPath, target);
      break;
    }
  }
}

async function streamZipEntry(
  archiveHandle: FileHandle,
  entry: PreparedZipEntry,
  consumeChunk: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
  const source =
    entry.compressedSize === 0
      ? Readable.from([])
      : archiveHandle.createReadStream({
          autoClose: false,
          start: entry.dataOffset,
          end: entry.dataOffset + entry.compressedSize - 1,
        });
  const verifier = new ZipEntryVerifier(entry, consumeChunk);

  if (entry.compressionMethod === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw archiveInvalid(
        `Stored ZIP entry has different compressed and uncompressed sizes: ${entry.entryPath}`,
      );
    }
    await pipeline(source, verifier);
    return;
  }

  const inflateStream = createInflateRaw();
  await pipeline(source, inflateStream, verifier);
  if (inflateStream.bytesWritten !== entry.compressedSize) {
    throw archiveInvalid(
      `ZIP deflate stream has trailing compressed data: ${entry.entryPath}`,
    );
  }
}

class ZipEntryVerifier extends Writable {
  readonly #consumeChunk: (chunk: Uint8Array) => Promise<void>;
  readonly #entry: PreparedZipEntry;
  readonly #crc32 = new Crc32();
  #size = 0;

  public constructor(
    entry: PreparedZipEntry,
    consumeChunk: (chunk: Uint8Array) => Promise<void>,
  ) {
    super();
    this.#entry = entry;
    this.#consumeChunk = consumeChunk;
  }

  public override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.#size += chunk.byteLength;
    if (this.#size > this.#entry.uncompressedSize) {
      callback(
        archiveInvalid(
          `ZIP entry exceeds its declared size: ${this.#entry.entryPath}`,
        ),
      );
      return;
    }

    this.#crc32.update(chunk);
    this.#consumeChunk(chunk).then(
      () => callback(),
      (error: unknown) =>
        callback(
          error instanceof Error
            ? error
            : archiveInvalid("ZIP entry consumer failed", error),
        ),
    );
  }

  public override _final(callback: (error?: Error | null) => void): void {
    if (this.#size !== this.#entry.uncompressedSize) {
      callback(
        archiveInvalid(
          `ZIP entry size does not match: ${this.#entry.entryPath}`,
        ),
      );
      return;
    }
    if (this.#crc32.digest() !== this.#entry.crc32) {
      callback(
        archiveInvalid(`ZIP entry CRC does not match: ${this.#entry.entryPath}`),
      );
      return;
    }
    callback();
  }
}

function assertSupportedZipFlags(flags: number): void {
  if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0) {
    throw archiveInvalid("Encrypted ZIP entries are not supported");
  }
  if ((flags & 0x0020) !== 0 || (flags & 0x2000) !== 0) {
    throw archiveInvalid("Patched or masked ZIP entries are not supported");
  }
}

function assertOptionalLocalValue(
  localValue: number,
  centralValue: number,
  label: string,
): void {
  if (localValue !== 0 && localValue !== centralValue) {
    throw archiveInvalid(`ZIP local ${label} disagrees with its central value`);
  }
}

function decodeZipName(rawName: Uint8Array, flags: number): string {
  if ((flags & 0x0800) === 0 && rawName.some((byte) => byte >= 0x80)) {
    throw archiveInvalid("Non-ASCII ZIP names must use the UTF-8 flag");
  }
  return decodeUtf8(rawName, "ZIP entry name is not valid UTF-8");
}

function decodeUtf8(value: Uint8Array, message: string): string {
  try {
    return utf8Decoder.decode(value);
  } catch (error) {
    throw archiveInvalid(message, error);
  }
}

function readZipMode(
  versionMadeBy: number,
  externalAttributes: number,
  entryName: string,
): { readonly kind: ZipEntryKind; readonly mode: number } {
  const hostPlatform = versionMadeBy >>> 8;
  const hasUnixAttributes = hostPlatform === 3 || hostPlatform === 19;
  const unixMode = hasUnixAttributes ? externalAttributes >>> 16 : 0;
  const fileType = unixMode & 0o170000;
  const nameLooksLikeDirectory = entryName.replaceAll("\\", "/").endsWith("/");
  const dosDirectory = (externalAttributes & 0x10) !== 0;

  let kind: ZipEntryKind;
  switch (fileType) {
    case 0:
    case 0o100000:
      kind = nameLooksLikeDirectory || dosDirectory ? "directory" : "file";
      break;
    case 0o040000:
      kind = "directory";
      break;
    case 0o120000:
      if (nameLooksLikeDirectory) {
        throw archiveInvalid("ZIP symbolic link name cannot end with a slash");
      }
      kind = "symlink";
      break;
    default:
      throw archiveInvalid("ZIP archive contains a special filesystem entry");
  }

  const fallbackMode = kind === "directory" ? 0o755 : 0o644;
  return {
    kind,
    mode: unixMode === 0 ? fallbackMode : unixMode & 0o777,
  };
}

async function readAt(
  archiveHandle: FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  const output = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const result = await archiveHandle.read(
      output,
      offset,
      length - offset,
      position + offset,
    );
    if (result.bytesRead === 0) {
      throw archiveInvalid("ZIP archive ended unexpectedly");
    }
    offset += result.bytesRead;
  }
  return output;
}
