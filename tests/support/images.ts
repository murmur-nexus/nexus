// Image bytes for tests: real headers (so imageDimensions reads them) on payloads that are
// not real images. Nothing here decodes pixels, so nothing needs them.

const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const be16 = (n: number) => [(n >>> 8) & 255, n & 255];

/** A PNG signature and IHDR for `width` x `height`, then `pad` bytes of filler. */
export function pngBytes(width: number, height: number, pad = 64): Uint8Array {
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...be32(13), 0x49, 0x48, 0x44, 0x52, ...be32(width), ...be32(height), 8, 6, 0, 0, 0,
    ...Array.from({ length: pad }, (_, i) => i % 256),
  ]);
}

/** A JPEG SOI and SOF0 for `width` x `height`, then an EOI. */
export function jpegBytes(width: number, height: number): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, ...be16(17), 8, ...be16(height), ...be16(width), 3, ...Array(9).fill(0), 0xff, 0xd9]);
}
