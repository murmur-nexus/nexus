/**
 * The pixel size of an image, read from its header bytes alone. Only the four formats a
 * capsule's tool call can attach are read: PNG, GIF, JPEG and WebP.
 *
 * `format` is what the bytes are, whatever they were labelled: an image is drawn only when
 * it agrees with the media type the frame named, since a terminal handed bytes it does not
 * expect draws garbage or nothing.
 */
type ImageFormat = "png" | "gif" | "jpeg" | "webp";

export interface ImageDimensions {
  format: ImageFormat;
  width: number;
  height: number;
}

/** The media type each format is attached under. */
export const FORMAT_MEDIA_TYPE: Readonly<Record<ImageFormat, string>> = {
  png: "image/png",
  gif: "image/gif",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWith(bytes: Uint8Array, prefix: readonly number[], at = 0): boolean {
  if (bytes.length < at + prefix.length) return false;
  return prefix.every((b, i) => bytes[at + i] === b);
}

function ascii(bytes: Uint8Array, at: number, length: number): string {
  if (bytes.length < at + length) return "";
  return String.fromCharCode(...bytes.subarray(at, at + length));
}

const be16 = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const be32 = (b: Uint8Array, at: number) => ((b[at] << 24) >>> 0) + ((b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]);
const le16 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const le24 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16);

function sized(format: ImageFormat, width: number, height: number): ImageDimensions | undefined {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return undefined;
  return { format, width, height };
}

function png(bytes: Uint8Array): ImageDimensions | undefined {
  // Signature, then the IHDR chunk: length (4), type (4), width (4), height (4).
  if (!startsWith(bytes, PNG_SIGNATURE) || bytes.length < 24) return undefined;
  if (ascii(bytes, 12, 4) !== "IHDR") return undefined;
  return sized("png", be32(bytes, 16), be32(bytes, 20));
}

function gif(bytes: Uint8Array): ImageDimensions | undefined {
  const magic = ascii(bytes, 0, 6);
  if ((magic !== "GIF87a" && magic !== "GIF89a") || bytes.length < 10) return undefined;
  // The logical screen descriptor follows the signature.
  return sized("gif", le16(bytes, 6), le16(bytes, 8));
}

// Start-of-frame markers carry the size; C4 (DHT), C8 (JPG) and CC (DAC) share the range
// and do not.
function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function jpeg(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1];
    // Fill bytes before a marker.
    if (marker === 0xff) {
      at++;
      continue;
    }
    // Markers without a length: TEM, RSTn.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    // End of image, or start of scan before any frame: there is no size to read.
    if (marker === 0xd9 || marker === 0xda) return undefined;
    const length = be16(bytes, at + 2);
    if (length < 2) return undefined;
    if (isStartOfFrame(marker)) {
      // length (2), precision (1), height (2), width (2).
      if (at + 9 > bytes.length) return undefined;
      return sized("jpeg", be16(bytes, at + 7), be16(bytes, at + 5));
    }
    at += 2 + length;
  }
  return undefined;
}

function webp(bytes: Uint8Array): ImageDimensions | undefined {
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return undefined;
  const chunk = ascii(bytes, 12, 4);
  const data = 20;
  if (chunk === "VP8 ") {
    // Frame tag (3), start code 9d 01 2a, then 14-bit width and height.
    if (bytes.length < data + 10 || !startsWith(bytes, [0x9d, 0x01, 0x2a], data + 3)) return undefined;
    return sized("webp", le16(bytes, data + 6) & 0x3fff, le16(bytes, data + 8) & 0x3fff);
  }
  if (chunk === "VP8L") {
    // Signature 0x2f, then 14 bits of width - 1 and 14 bits of height - 1.
    if (bytes.length < data + 5 || bytes[data] !== 0x2f) return undefined;
    const b1 = bytes[data + 1];
    const b2 = bytes[data + 2];
    const b3 = bytes[data + 3];
    const b4 = bytes[data + 4];
    const width = 1 + (((b2 & 0x3f) << 8) | b1);
    const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
    return sized("webp", width, height);
  }
  if (chunk === "VP8X") {
    // Flags (1), reserved (3), canvas width - 1 (3), canvas height - 1 (3).
    if (bytes.length < data + 10) return undefined;
    return sized("webp", 1 + le24(bytes, data + 4), 1 + le24(bytes, data + 7));
  }
  return undefined;
}

/** The format and pixel size of `bytes`, or undefined when they are none of the four formats. */
export function imageDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  return png(bytes) ?? gif(bytes) ?? jpeg(bytes) ?? webp(bytes);
}
