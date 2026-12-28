export const MAX_PI_RPC_FRAME_BYTES = 16 * 1024 * 1024;

export type FramedJsonLine =
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; code: 'PI_RPC_OVERSIZED_FRAME' | 'PI_RPC_INVALID_JSON'; byteLength: number; error: string };

/**
 * Strict LF (0x0A) byte-level NDJSON framer for `pi --mode rpc`.
 * Never uses Node `readline` so Unicode U+2028 / U+2029 inside JSON strings remain 100% intact (RT-01).
 * Enforces 16 MiB single-frame host OOM protection.
 */
export class StrictLfJsonlFramer {
  private readonly maxBytes: number;
  private buf: Buffer = Buffer.alloc(0);
  private droppingOversized = false;
  private droppedBytes = 0;

  constructor(maxBytes = MAX_PI_RPC_FRAME_BYTES) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer): FramedJsonLine[] {
    const out: FramedJsonLine[] = [];
    let offset = 0;

    while (offset < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, offset);

      if (this.droppingOversized) {
        if (nlIdx === -1) {
          this.droppedBytes += chunk.length - offset;
          return out;
        }
        this.droppedBytes += nlIdx - offset;
        out.push({
          ok: false,
          code: 'PI_RPC_OVERSIZED_FRAME',
          byteLength: this.droppedBytes,
          error: `Dropped Pi RPC frame exceeding ${this.maxBytes} bytes`,
        });
        this.droppingOversized = false;
        this.droppedBytes = 0;
        offset = nlIdx + 1;
        continue;
      }

      if (nlIdx === -1) {
        const piece = chunk.subarray(offset);
        if (this.buf.length + piece.length > this.maxBytes) {
          this.droppingOversized = true;
          this.droppedBytes = this.buf.length + piece.length;
          this.buf = Buffer.alloc(0);
        } else {
          this.buf = this.buf.length === 0 ? Buffer.from(piece) : Buffer.concat([this.buf, piece]);
        }
        return out;
      }

      const segment = chunk.subarray(offset, nlIdx);
      const totalLen = this.buf.length + segment.length;
      if (totalLen > this.maxBytes) {
        this.buf = Buffer.alloc(0);
        out.push({
          ok: false,
          code: 'PI_RPC_OVERSIZED_FRAME',
          byteLength: totalLen,
          error: `Dropped Pi RPC frame exceeding ${this.maxBytes} bytes`,
        });
      } else {
        let lineBuf = this.buf.length === 0 ? segment : Buffer.concat([this.buf, segment]);
        this.buf = Buffer.alloc(0);
        if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
        }
        const text = lineBuf.toString('utf8');
        if (text.length > 0) {
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            out.push({ ok: true, record: parsed });
          } catch (err) {
            out.push({
              ok: false,
              code: 'PI_RPC_INVALID_JSON',
              byteLength: lineBuf.length,
              error: err instanceof Error ? err.message : 'Invalid JSON line',
            });
          }
        }
      }
      offset = nlIdx + 1;
    }

    return out;
  }
}
