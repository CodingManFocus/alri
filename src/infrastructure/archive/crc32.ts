const crc32Table = createCrc32Table();

export class Crc32 {
  #value = 0xffffffff;

  public update(chunk: Uint8Array): void {
    for (const byte of chunk) {
      const tableIndex = (this.#value ^ byte) & 0xff;
      this.#value = (this.#value >>> 8) ^ (crc32Table[tableIndex] ?? 0);
    }
  }

  public digest(): number {
    return (this.#value ^ 0xffffffff) >>> 0;
  }
}

function createCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }

  return table;
}
