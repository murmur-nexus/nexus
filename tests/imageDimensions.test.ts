// imageDimensions reads the pixel size from each format's header, built here byte by byte.
import { test } from "node:test";
import assert from "node:assert/strict";
import { imageDimensions } from "../src/imageDimensions.js";

const bytes = (...parts: (number[] | string)[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)));
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const be16 = (n: number) => [(n >>> 8) & 255, n & 255];
const le16 = (n: number) => [n & 255, (n >>> 8) & 255];
const le24 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255];
const le32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];

function pngHeader(width: number, height: number): Uint8Array {
  return bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], be32(13), "IHDR", be32(width), be32(height), [8, 6, 0, 0, 0]);
}

test("PNG: IHDR width and height", () => {
  assert.deepEqual(imageDimensions(pngHeader(1440, 900)), { format: "png", width: 1440, height: 900 });
});

test("GIF: the logical screen descriptor, both versions", () => {
  assert.deepEqual(imageDimensions(bytes("GIF89a", le16(320), le16(200), [0, 0, 0])), { format: "gif", width: 320, height: 200 });
  assert.deepEqual(imageDimensions(bytes("GIF87a", le16(1), le16(2), [0, 0, 0])), { format: "gif", width: 1, height: 2 });
});

test("JPEG: skips APP and DHT segments to the first start-of-frame", () => {
  const app0 = [0xff, 0xe0, ...be16(16), ...Array(14).fill(0)];
  const dht = [0xff, 0xc4, ...be16(4), 0, 0];
  const sof2 = [0xff, 0xc2, ...be16(17), 8, ...be16(768), ...be16(1024), 3, ...Array(9).fill(0)];
  assert.deepEqual(imageDimensions(bytes([0xff, 0xd8], app0, dht, sof2)), { format: "jpeg", width: 1024, height: 768 });
  // Start of scan before any frame: no size to read.
  assert.equal(imageDimensions(bytes([0xff, 0xd8], [0xff, 0xda, 0, 2])), undefined);
});

test("WebP: VP8, VP8L and VP8X chunks", () => {
  const riff = (chunk: string, body: number[]) => bytes("RIFF", le32(4 + 8 + body.length), "WEBP", chunk, le32(body.length), body);
  const vp8 = riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(640), ...le16(480)]);
  assert.deepEqual(imageDimensions(vp8), { format: "webp", width: 640, height: 480 });
  // VP8L: 14 bits of width - 1 then 14 bits of height - 1, packed little-endian.
  const w = 300 - 1;
  const h = 150 - 1;
  const packed = w | (h << 14);
  const vp8l = riff("VP8L", [0x2f, packed & 255, (packed >>> 8) & 255, (packed >>> 16) & 255, (packed >>> 24) & 255]);
  assert.deepEqual(imageDimensions(vp8l), { format: "webp", width: 300, height: 150 });
  const vp8x = riff("VP8X", [0, 0, 0, 0, ...le24(1919), ...le24(1079)]);
  assert.deepEqual(imageDimensions(vp8x), { format: "webp", width: 1920, height: 1080 });
});

test("garbage, truncated headers and empty input read as undefined", () => {
  assert.equal(imageDimensions(new Uint8Array()), undefined);
  assert.equal(imageDimensions(bytes("hello world, not an image")), undefined);
  assert.equal(imageDimensions(pngHeader(10, 10).subarray(0, 20)), undefined);
  assert.equal(imageDimensions(pngHeader(0, 10)), undefined, "a zero dimension is no image");
  assert.equal(imageDimensions(bytes("RIFF", le32(4), "WEBP", "ABCD")), undefined);
});
