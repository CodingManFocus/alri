import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";

import { AlriError } from "../src/domain/errors.js";
import {
  detectArchiveFormat,
  extractArchive,
} from "../src/infrastructure/archive/archiveExtractor.js";

interface TarFixtureEntry {
  readonly content?: string | Uint8Array;
  readonly linkTarget?: string;
  readonly mode?: number;
  readonly path: string;
  readonly type?: "directory" | "file" | "symlink";
}

interface ZipFixtureEntry {
  readonly content?: string | Uint8Array;
  readonly corruptCrc?: boolean;
  readonly method?: "deflate" | "store";
  readonly mode?: number;
  readonly name: string;
  readonly type?: "directory" | "file" | "symlink";
  readonly useDataDescriptor?: boolean;
}

test("detects supported archive filename extensions", () => {
  assert.equal(detectArchiveFormat("llama.tar.gz"), "tarGzip");
  assert.equal(detectArchiveFormat("llama.TGZ"), "tarGzip");
  assert.equal(detectArchiveFormat("llama.ZIP"), "zip");
  assert.throws(() => detectArchiveFormat("llama.tar"), isArchiveInvalid);
});

test("extracts TAR.GZ files, directories, modes, and safe symbolic links", async (context) => {
  const workspace = await createWorkspace(context);
  const archivePath = join(workspace, "llama.tar.gz");
  const destination = join(workspace, "output");
  await writeFile(
    archivePath,
    gzipSync(
      createTar([
        { path: "llama/", type: "directory", mode: 0o750 },
        { path: "llama/bin/", type: "directory", mode: 0o751 },
        {
          path: "llama/bin/llama-server",
          content: "server binary",
          mode: 0o755,
        },
        {
          path: "llama/settings.json",
          content: "{}\n",
          mode: 0o640,
        },
        {
          path: "llama/server",
          type: "symlink",
          linkTarget: "bin/llama-server",
          mode: 0o777,
        },
      ]),
    ),
  );

  await extractArchive(archivePath, destination);

  assert.equal(
    await readFile(join(destination, "llama/bin/llama-server"), "utf8"),
    "server binary",
  );
  assert.equal(
    await readFile(join(destination, "llama/settings.json"), "utf8"),
    "{}\n",
  );
  assert.equal(await readlink(join(destination, "llama/server")), "bin/llama-server");
  if (process.platform !== "win32") {
    assert.equal(
      (await stat(join(destination, "llama/bin/llama-server"))).mode & 0o777,
      0o755,
    );
    assert.equal(
      (await stat(join(destination, "llama/settings.json"))).mode & 0o777,
      0o640,
    );
    assert.equal((await stat(join(destination, "llama/bin"))).mode & 0o777, 0o751);
  }
});

test("extracts the .tgz alias", async (context) => {
  const workspace = await createWorkspace(context);
  const archivePath = join(workspace, "runtime.tgz");
  const destination = join(workspace, "output");
  await writeFile(
    archivePath,
    gzipSync(createTar([{ path: "runtime/readme.txt", content: "ready" }])),
  );

  await extractArchive(archivePath, destination);
  assert.equal(await readFile(join(destination, "runtime/readme.txt"), "utf8"), "ready");
});

test("rejects unsafe TAR entry paths", async (context) => {
  for (const [index, entryPath] of [
    "../outside.txt",
    "/absolute.txt",
    "C:/drive.txt",
  ].entries()) {
    const workspace = await createWorkspace(context);
    const archivePath = join(workspace, `unsafe-${index}.tar.gz`);
    await writeFile(
      archivePath,
      gzipSync(createTar([{ path: entryPath, content: "unsafe" }])),
    );

    await assert.rejects(
      extractArchive(archivePath, join(workspace, "output")),
      isArchiveInvalid,
    );
  }
});

test("rejects TAR symbolic links that escape the destination", async (context) => {
  const workspace = await createWorkspace(context);
  const archivePath = join(workspace, "unsafe-link.tar.gz");
  await writeFile(
    archivePath,
    gzipSync(
      createTar([
        {
          path: "runtime/link",
          type: "symlink",
          linkTarget: "../../outside",
        },
      ]),
    ),
  );

  await assert.rejects(
    extractArchive(archivePath, join(workspace, "output")),
    isArchiveInvalid,
  );
});

test("rejects corrupt TAR headers and damaged gzip streams", async (context) => {
  const workspace = await createWorkspace(context);
  const corruptHeader = createTar([{ path: "runtime/file", content: "value" }]);
  corruptHeader[0] = (corruptHeader[0] ?? 0) ^ 1;
  const badHeaderPath = join(workspace, "bad-header.tar.gz");
  await writeFile(badHeaderPath, gzipSync(corruptHeader));
  await assert.rejects(
    extractArchive(badHeaderPath, join(workspace, "header-output")),
    isArchiveInvalid,
  );

  const damagedGzipPath = join(workspace, "damaged.tgz");
  const compressed = gzipSync(
    createTar([{ path: "runtime/file", content: "value" }]),
  );
  await writeFile(damagedGzipPath, compressed.subarray(0, compressed.byteLength - 5));
  await assert.rejects(
    extractArchive(damagedGzipPath, join(workspace, "gzip-output")),
    isArchiveInvalid,
  );
});

test("extracts stored and deflated ZIP entries with descriptors, modes, and links", async (context) => {
  const workspace = await createWorkspace(context);
  const archivePath = join(workspace, "llama.zip");
  const destination = join(workspace, "output");
  await writeFile(
    archivePath,
    createZip([
      { name: "llama/", type: "directory", mode: 0o750 },
      { name: "llama/bin/", type: "directory", mode: 0o751 },
      {
        name: "llama/bin/llama-server",
        content: "deflated server",
        method: "deflate",
        mode: 0o755,
        useDataDescriptor: true,
      },
      {
        name: "llama/license.txt",
        content: "stored license",
        method: "store",
        mode: 0o640,
      },
      {
        name: "llama/server",
        content: "bin/llama-server",
        method: "deflate",
        mode: 0o777,
        type: "symlink",
      },
    ]),
  );

  await extractArchive(archivePath, destination);

  assert.equal(
    await readFile(join(destination, "llama/bin/llama-server"), "utf8"),
    "deflated server",
  );
  assert.equal(
    await readFile(join(destination, "llama/license.txt"), "utf8"),
    "stored license",
  );
  assert.equal(await readlink(join(destination, "llama/server")), "bin/llama-server");
  if (process.platform !== "win32") {
    assert.equal(
      (await stat(join(destination, "llama/bin/llama-server"))).mode & 0o777,
      0o755,
    );
    assert.equal(
      (await stat(join(destination, "llama/license.txt"))).mode & 0o777,
      0o640,
    );
    assert.equal((await stat(join(destination, "llama/bin"))).mode & 0o777, 0o751);
  }
});

test("rejects unsafe and NUL-containing ZIP entry paths", async (context) => {
  for (const [index, entryPath] of [
    "../outside.txt",
    "/absolute.txt",
    "C:\\drive.txt",
    "nul\0name.txt",
  ].entries()) {
    const workspace = await createWorkspace(context);
    const archivePath = join(workspace, `unsafe-${index}.zip`);
    await writeFile(
      archivePath,
      createZip([{ name: entryPath, content: "unsafe" }]),
    );

    await assert.rejects(
      extractArchive(archivePath, join(workspace, "output")),
      isArchiveInvalid,
    );
  }
});

test("rejects ZIP links that escape and files below existing links", async (context) => {
  const workspace = await createWorkspace(context);
  const unsafeLinkArchive = join(workspace, "unsafe-link.zip");
  await writeFile(
    unsafeLinkArchive,
    createZip([
      {
        name: "runtime/link",
        content: "../../outside",
        type: "symlink",
      },
    ]),
  );
  await assert.rejects(
    extractArchive(unsafeLinkArchive, join(workspace, "link-output")),
    isArchiveInvalid,
  );

  const outside = join(workspace, "outside");
  const destination = join(workspace, "output");
  await mkdir(outside);
  await mkdir(destination);
  await symlink(outside, join(destination, "linked"));
  const traversalArchive = join(workspace, "existing-link.zip");
  await writeFile(
    traversalArchive,
    createZip([{ name: "linked/created.txt", content: "unsafe" }]),
  );
  await assert.rejects(
    extractArchive(traversalArchive, destination),
    isArchiveInvalid,
  );
  await assert.rejects(readFile(join(outside, "created.txt")), { code: "ENOENT" });
});

test("rejects ZIP CRC mismatches and truncated archives", async (context) => {
  const workspace = await createWorkspace(context);
  const crcArchive = join(workspace, "crc.zip");
  await writeFile(
    crcArchive,
    createZip([{ name: "runtime/file", content: "value", corruptCrc: true }]),
  );
  await assert.rejects(
    extractArchive(crcArchive, join(workspace, "crc-output")),
    isArchiveInvalid,
  );

  const validZip = createZip([{ name: "runtime/file", content: "value" }]);
  const truncatedArchive = join(workspace, "truncated.zip");
  await writeFile(truncatedArchive, validZip.subarray(0, validZip.byteLength - 8));
  await assert.rejects(
    extractArchive(truncatedArchive, join(workspace, "truncated-output")),
    isArchiveInvalid,
  );
});

async function createWorkspace(context: TestContext): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "alri-archive-test-"));
  context.after(async () => {
    await rm(workspace, { force: true, recursive: true });
  });
  return workspace;
}

function isArchiveInvalid(error: unknown): boolean {
  return error instanceof AlriError && error.code === "archiveInvalid";
}

function createTar(entries: readonly TarFixtureEntry[]): Buffer {
  const records: Buffer[] = [];
  for (const entry of entries) {
    const type = entry.type ?? "file";
    const content =
      type === "file" ? toBuffer(entry.content ?? Buffer.alloc(0)) : Buffer.alloc(0);
    const header = Buffer.alloc(512);
    writeTarString(header, 0, 100, entry.path);
    writeTarOctal(header, 100, 8, entry.mode ?? defaultMode(type));
    writeTarOctal(header, 108, 8, 0);
    writeTarOctal(header, 116, 8, 0);
    writeTarOctal(header, 124, 12, content.byteLength);
    writeTarOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = type === "file" ? 0x30 : type === "directory" ? 0x35 : 0x32;
    if (entry.linkTarget !== undefined) {
      writeTarString(header, 157, 100, entry.linkTarget);
    }
    writeTarString(header, 257, 6, "ustar");
    header[262] = 0;
    writeTarString(header, 263, 2, "00");
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    const checksumText = checksum.toString(8).padStart(6, "0");
    header.write(checksumText, 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;
    records.push(header, content);
    const padding = (512 - (content.byteLength % 512)) % 512;
    if (padding > 0) {
      records.push(Buffer.alloc(padding));
    }
  }
  records.push(Buffer.alloc(1024));
  return Buffer.concat(records);
}

function writeTarString(
  destination: Buffer,
  offset: number,
  length: number,
  value: string,
): void {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.byteLength > length) {
    throw new Error(`Fixture TAR field is too long: ${value}`);
  }
  encoded.copy(destination, offset);
}

function writeTarOctal(
  destination: Buffer,
  offset: number,
  length: number,
  value: number,
): void {
  const encoded = value.toString(8).padStart(length - 1, "0");
  destination.write(encoded, offset, length - 1, "ascii");
  destination[offset + length - 1] = 0;
}

function defaultMode(type: "directory" | "file" | "symlink"): number {
  return type === "directory" ? 0o755 : type === "symlink" ? 0o777 : 0o644;
}

function createZip(entries: readonly ZipFixtureEntry[]): Buffer {
  const localRecords: Buffer[] = [];
  const centralRecords: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const type = entry.type ?? "file";
    const content = type === "directory" ? Buffer.alloc(0) : toBuffer(entry.content ?? "");
    const compressed =
      entry.method === "store" || type === "directory"
        ? content
        : deflateRawSync(content);
    const method = entry.method === "store" || type === "directory" ? 0 : 8;
    const actualCrc = calculateCrc32(content);
    const declaredCrc = entry.corruptCrc ? (actualCrc ^ 1) >>> 0 : actualCrc;
    const rawName = Buffer.from(entry.name, "utf8");
    const flags = 0x0800 | (entry.useDataDescriptor ? 0x0008 : 0);
    const descriptor = entry.useDataDescriptor
      ? createZipDataDescriptor(declaredCrc, compressed.byteLength, content.byteLength)
      : Buffer.alloc(0);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    if (!entry.useDataDescriptor) {
      localHeader.writeUInt32LE(declaredCrc, 14);
      localHeader.writeUInt32LE(compressed.byteLength, 18);
      localHeader.writeUInt32LE(content.byteLength, 22);
    }
    localHeader.writeUInt16LE(rawName.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);
    localRecords.push(localHeader, rawName, compressed, descriptor);

    const unixType =
      type === "directory" ? 0o040000 : type === "symlink" ? 0o120000 : 0o100000;
    const unixMode = unixType | (entry.mode ?? defaultMode(type));
    const externalAttributes =
      (((unixMode << 16) >>> 0) | (type === "directory" ? 0x10 : 0)) >>> 0;
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(declaredCrc, 16);
    centralHeader.writeUInt32LE(compressed.byteLength, 20);
    centralHeader.writeUInt32LE(content.byteLength, 24);
    centralHeader.writeUInt16LE(rawName.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttributes, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralRecords.push(centralHeader, rawName);

    localOffset +=
      localHeader.byteLength +
      rawName.byteLength +
      compressed.byteLength +
      descriptor.byteLength;
  }

  const centralDirectory = Buffer.concat(centralRecords);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDirectory.byteLength, 12);
  endRecord.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localRecords, centralDirectory, endRecord]);
}

function createZipDataDescriptor(
  crc32: number,
  compressedSize: number,
  uncompressedSize: number,
): Buffer {
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0);
  descriptor.writeUInt32LE(crc32, 4);
  descriptor.writeUInt32LE(compressedSize, 8);
  descriptor.writeUInt32LE(uncompressedSize, 12);
  return descriptor;
}

function toBuffer(value: string | Uint8Array): Buffer {
  return typeof value === "string" ? Buffer.from(value) : Buffer.from(value);
}

function calculateCrc32(content: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of content) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
