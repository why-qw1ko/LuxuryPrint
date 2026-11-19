let gb18030Bmp: Uint32Array | undefined;

function writeFourBytes(bytes: Uint8Array, offset: number, pointer: number): void {
  bytes[offset] = 0x81 + Math.floor(pointer / 12_600);
  bytes[offset + 1] = 0x30 + Math.floor(pointer / 1_260) % 10;
  bytes[offset + 2] = 0x81 + Math.floor(pointer / 10) % 126;
  bytes[offset + 3] = 0x30 + pointer % 10;
}

function readGb18030Index(): Uint32Array {
  const decoder = new TextDecoder("gb18030", { fatal: true });
  const index = new Uint32Array(0x10000);
  const bytes = new Uint8Array(4);

  // The WHATWG decoder implements the complete BMP mapping, including the GBK extensions.
  // Invert it once and prefer the two-byte representation when a character has both forms.
  for (let pointer = 0; pointer < 39_420; pointer++) {
    writeFourBytes(bytes, 0, pointer);
    index[decoder.decode(bytes).codePointAt(0)!] = 0x10000 + pointer;
  }
  const pair = bytes.subarray(0, 2);
  for (let high = 0x81; high <= 0xfe; high++) {
    pair[0] = high;
    for (let low = 0x40; low <= 0xfe; low++) {
      if (low === 0x7f) continue;
      pair[1] = low;
      index[decoder.decode(pair).codePointAt(0)!] = (high << 8) | low;
    }
  }
  return index;
}

export function encodeGb18030(text: string): Buffer {
  const bytes = Buffer.allocUnsafe(text.length * 4);
  let offset = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint < 0x80) {
      bytes[offset++] = codePoint;
      continue;
    }
    if (codePoint >= 0x10000) {
      writeFourBytes(bytes, offset, 189_000 + codePoint - 0x10000);
      offset += 4;
      continue;
    }
    const encoded = (gb18030Bmp ??= readGb18030Index())[codePoint]!;
    if (encoded === 0) throw new RangeError("Invalid Unicode scalar for GB18030 encoding");
    if (encoded >= 0x10000) {
      writeFourBytes(bytes, offset, encoded - 0x10000);
      offset += 4;
    } else {
      bytes[offset++] = encoded >> 8;
      bytes[offset++] = encoded & 0xff;
    }
  }
  return bytes.subarray(0, offset);
}
