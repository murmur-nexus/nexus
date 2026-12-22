// b5adc4e3 S11: the zip reader and writer a packed preset rests on (src/transit/presetPackage/zip.ts).
// The writer gives the same bytes for the same entries, and the reader gives them back with their
// executable bits; the reader refuses what mur's check_preset_entries refuses, and encryption,
// zip64 and any method but stored and deflated, before anything past the ceiling is inflated.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { crc32, maxDecompressedBytes, readZip, writeZip, type ZipEntry } from "../src/transit/presetPackage/zip.js";

const MiB = 1024 * 1024;

function entry(name: string, text: string | Buffer, executable = false): ZipEntry {
  return { name, bytes: typeof text === "string" ? Buffer.from(text, "utf8") : text, executable };
}

/** The offsets of every central directory header in `zip`, in order. */
function centralOffsets(zip: Buffer): number[] {
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(at);
    at += 46 + zip.readUInt16LE(at + 28) + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return out;
}

function refusal(zip: Buffer, opts?: { maxTotalBytes?: number }): string {
  const r = readZip(zip, opts);
  assert.equal(r.ok, false, "the archive is refused");
  return (r as { problem: string }).problem;
}

test("S11: a round trip gives back every entry's bytes and executable bit, and the same entries give the same archive", () => {
  const random = randomBytes(MiB);
  const entries = [
    entry("package.yaml", "format: 1\nname: preset-demo\n"),
    entry("empty.txt", ""),
    entry("big/random.bin", random),
    entry("big/zeros.bin", Buffer.alloc(MiB)),
    entry("docs/ünïcode-名前.md", "# ünïcode\n"),
    entry("scripts/go.sh", "#!/bin/sh\necho go\n", true),
    ...Array.from({ length: 200 }, (_, i) => entry(`many/file-${String(i).padStart(3, "0")}.txt`, `file ${i}\n`.repeat(i))),
  ];
  const zip = writeZip(entries);
  assert.deepEqual(writeZip([...entries].reverse()), zip, "the order entries are given in does not change the bytes");
  const read = readZip(zip);
  assert.ok(read.ok, (read as { problem?: string }).problem);
  const names = read.entries.map((e) => e.name);
  assert.deepEqual(names, [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))), "entries are sorted by name");
  assert.equal(read.entries.length, entries.length);
  for (const e of entries) {
    const got: ZipEntry | undefined = read.entries.find((r) => r.name === e.name);
    assert.ok(got !== undefined, e.name);
    assert.ok(got.bytes.equals(e.bytes), `${e.name} keeps its bytes`);
    assert.equal(got.executable, e.executable, `${e.name} keeps its executable bit`);
  }
  // Random bytes do not shrink, so they are stored; zeros are deflated.
  const offsets = centralOffsets(zip);
  const method = (name: string) => zip.readUInt16LE(offsets[read.entries.findIndex((e) => e.name === name)] + 10);
  assert.equal(method("big/random.bin"), 0);
  assert.equal(method("big/zeros.bin"), 8);
  // Fixed fields: made by unix 2.0, UTF-8 names, 1980-01-01 00:00, modes 0644 and 0755.
  for (const [i, at] of offsets.entries()) {
    assert.equal(zip.readUInt16LE(at + 4), (3 << 8) | 20);
    assert.equal(zip.readUInt16LE(at + 8) & 0x0800, 0x0800);
    assert.equal(zip.readUInt16LE(at + 12), 0);
    assert.equal(zip.readUInt16LE(at + 14), 0x21);
    assert.equal(zip.readUInt32LE(at + 38) >>> 16, read.entries[i].executable ? 0o100755 : 0o100644);
  }
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926, "the standard CRC-32 check value");
});

test("S11: a name given twice is refused by the writer", () => {
  assert.throws(() => writeZip([entry("a", "1"), entry("a", "2")]), /given twice/);
});

test("S11: each unsafe or unreadable archive is refused with its reason", () => {
  const base = () => writeZip([entry("a.txt", "hello hello hello hello hello\n"), entry("b.txt", "b\n")]);
  const local = 0;

  // A method other than stored or deflated, in both headers.
  let zip = base();
  zip.writeUInt16LE(12, local + 8);
  zip.writeUInt16LE(12, centralOffsets(zip)[0] + 10);
  assert.match(refusal(zip), /entry 'a\.txt' uses compression method 12/);

  // The encryption bit.
  zip = base();
  zip.writeUInt16LE(zip.readUInt16LE(centralOffsets(zip)[0] + 8) | 1, centralOffsets(zip)[0] + 8);
  assert.match(refusal(zip), /entry 'a\.txt' is encrypted/);

  // Local and central headers that disagree.
  zip = base();
  zip.writeUInt32LE((zip.readUInt32LE(local + 14) ^ 1) >>> 0, local + 14);
  assert.match(refusal(zip), /entry 'a\.txt': its local header and the central directory disagree on its CRC/);

  // A CRC both headers agree on, and the content does not have.
  zip = base();
  const bad = (zip.readUInt32LE(local + 14) ^ 1) >>> 0;
  zip.writeUInt32LE(bad, local + 14);
  zip.writeUInt32LE(bad, centralOffsets(zip)[0] + 16);
  assert.match(refusal(zip), /entry 'a\.txt' fails its CRC check/);

  // A symlink, by its unix mode.
  zip = base();
  zip.writeUInt32LE((0o120777 << 16) >>> 0, centralOffsets(zip)[1] + 38);
  assert.match(refusal(zip), /entry 'b\.txt' is a symlink/);

  // Any other file that is not regular, and a folder entry, which is skipped.
  zip = base();
  zip.writeUInt32LE((0o010644 << 16) >>> 0, centralOffsets(zip)[1] + 38);
  assert.match(refusal(zip), /entry 'b\.txt' is not a regular file/);
  zip = writeZip([entry("a.txt", "a"), entry("dir/", "")]);
  const withFolder = readZip(zip);
  assert.ok(withFolder.ok);
  assert.deepEqual(withFolder.entries.map((e) => e.name), ["a.txt"]);

  // Names that escape, are absolute, hold a backslash, or name one path twice.
  assert.match(refusal(writeZip([entry("../escape", "x")])), /entry '\.\.\/escape' has an unsafe path: it contains a '\.\.' component/);
  assert.match(refusal(writeZip([entry("a/../../escape", "x")])), /contains a '\.\.' component/);
  assert.match(refusal(writeZip([entry("/abs", "x")])), /entry '\/abs' is an absolute path/);
  assert.match(refusal(writeZip([entry("a\\b", "x")])), /holds a backslash/);
  assert.match(refusal(writeZip([entry("a", "1"), entry("./a", "2")])), /entry '(\.\/)?a' names the same path as entry '(\.\/)?a'/);
  assert.match(refusal(writeZip([entry("x//y", "1"), entry("x/y", "2")])), /names the same path/);

  // Not a zip at all, and a zip64 marker.
  assert.match(refusal(Buffer.from("not a zip")), /not a zip archive/);
  zip = base();
  zip.writeUInt32LE(0xffffffff, centralOffsets(zip)[0] + 24);
  assert.match(refusal(zip), /uses zip64/);
});

test("S11: the ceiling is checked from the headers before anything is inflated", () => {
  // Two deflated entries of 1000 bytes; the second's data is broken, so inflating it would fail.
  const zip = writeZip([entry("a.txt", "a".repeat(1000)), entry("b.txt", "b".repeat(1000))]);
  const second = centralOffsets(zip)[1];
  const dataAt = zip.readUInt32LE(second + 42) + 30 + zip.readUInt16LE(second + 28);
  zip.fill(0xff, dataAt, dataAt + zip.readUInt32LE(second + 20));
  assert.match(refusal(zip, { maxTotalBytes: 1500 }), /entry 'b\.txt' takes its entries past the 1500-byte decompression ceiling/);
  // Under a ceiling that holds both, the broken entry is reached and refused for itself.
  assert.match(refusal(zip, { maxTotalBytes: 5000 }), /entry 'b\.txt' does not inflate|inflates/);

  // An entry that inflates past the size its headers declare is cut off there.
  const liar = writeZip([entry("c.txt", "c".repeat(4000))]);
  const at = centralOffsets(liar)[0];
  liar.writeUInt32LE(10, 22);
  liar.writeUInt32LE(10, at + 24);
  assert.match(refusal(liar), /entry 'c\.txt' inflates past the size it declares/);
});

test("S11: the ceiling is MURMUR_MAX_ARTIFACT_DECOMPRESSED_BYTES when it is a positive whole number, else 500 MiB", () => {
  assert.equal(maxDecompressedBytes({}), 500 * MiB);
  assert.equal(maxDecompressedBytes({ MURMUR_MAX_ARTIFACT_DECOMPRESSED_BYTES: "1024" }), 1024);
  assert.equal(maxDecompressedBytes({ MURMUR_MAX_ARTIFACT_DECOMPRESSED_BYTES: "0" }), 500 * MiB);
  assert.equal(maxDecompressedBytes({ MURMUR_MAX_ARTIFACT_DECOMPRESSED_BYTES: "lots" }), 500 * MiB);
});
