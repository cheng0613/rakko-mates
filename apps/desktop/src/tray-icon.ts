import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

/**
 * Generates a crisp 32x32 RGBA PNG brand mark in pure Node (zero external image assets or native libs).
 * Displays a rounded dark-charcoal tile with warm paper glyph and optional alert dot.
 */
export function buildRakkoTrayIconPng(hasAttention = false): Buffer {
  const size = 32;
  const raw = Buffer.alloc(size * (1 + size * 4));

  for (let y = 0; y < size; y += 1) {
    const rowOff = y * (1 + size * 4);
    raw[rowOff] = 0; // filter: None
    for (let x = 0; x < size; x += 1) {
      const px = rowOff + 1 + x * 4;
      // Rounded square tile (radius 7)
      const cx = x < 7 ? 7 - x : x > size - 8 ? x - (size - 8) : 0;
      const cy = y < 7 ? 7 - y : y > size - 8 ? y - (size - 8) : 0;
      const inside = cx * cx + cy * cy <= 49;

      if (!inside) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // Warm obsidian background (#221f1c)
      let r = 34;
      let g = 31;
      let b = 28;
      let a = 255;

      // Stylized "R" glyph in warm ivory (#f6f2eb)
      const inStem = x >= 9 && x <= 12 && y >= 8 && y <= 23;
      const inTopBar = x >= 9 && x <= 20 && y >= 8 && y <= 11;
      const inMidBar = x >= 9 && x <= 19 && y >= 14 && y <= 17;
      const inRightLoop = x >= 18 && x <= 21 && y >= 10 && y <= 15;
      const inLeg = y >= 17 && y <= 23 && Math.abs(x - (14 + Math.round((y - 17) * 1.15))) <= 1.5;

      if (inStem || inTopBar || inMidBar || inRightLoop || inLeg) {
        r = 246;
        g = 242;
        b = 235;
      }

      // Attention dot at top-right corner when approvals/human gates are pending
      if (hasAttention) {
        const dx = x - 25;
        const dy = y - 7;
        if (dx * dx + dy * dy <= 20) {
          r = 217;
          g = 119;
          b = 6;
        }
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
