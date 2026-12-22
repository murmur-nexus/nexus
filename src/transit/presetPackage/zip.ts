// The zip reader and writer of a packed preset (`<name>-<version>.mur.zip`, ADR 0022 section 6).
// The writer makes byte-identical archives from the same entries: no folder entries, entries
// sorted by name, a fixed 1980-01-01 timestamp, unix modes 0644 or 0755, UTF-8 names, sizes and
// CRC in the local header and no zip64. The reader takes stored and deflated entries only, and
// refuses what mur's `check_preset_entries` refuses (a `..` component, an absolute name, a
// symlink, two entries naming one path, more than the decompression ceiling, local and central
// headers that disagree), plus encryption, zip64 and any other method. Pure: no file is read or
// written here. No zip package is used: those add streaming, encryption and zip64 that a preset
// would then have to refuse, and do not pin their output byte for byte.

import { deflateRawSync, inflateRawSync } from "node:zlib";

export interface ZipEntry {
  /** Relative, `/` separators. */
  name: string;
  bytes: Buffer;
  executable: boolean;
}

export type ZipRead = { ok: true; entries: ZipEntry[] } | { ok: false; problem: string };

/** The environment variable mur reads the decompression ceiling from, in bytes. */
export const MAX_DECOMPRESSED_ENV = "MURMUR_MAX_ARTIFACT_DECOMPRESSED_BYTES";
/** mur's default decompression ceiling: 500 MiB. */
export const DEFAULT_MAX_DECOMPRESSED_BYTES = 500 * 1024 * 1024;

/** `MURMUR_MAX_ARTIFACT_DECOMPRESSED_BYTES` when it is a positive whole number, else 500 MiB. */
export function maxDecompressedBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[MAX_DECOMPRESSED_ENV];
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return DEFAULT_MAX_DECOMPRESSED_BYTES;
}

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const LOCAL_SIZE = 30;
const CENTRAL_SIZE = 46;
const END_SIZE = 22;
const VERSION_NEEDED = 20;
const VERSION_MADE_BY = (3 << 8) | 20;
const UTF8_FLAG = 0x0800;
/** 1980-01-01 in DOS date form; the time is 00:00. */
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** The CRC-32 of `bytes`, as zip stores it. */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * The archive of `entries`, sorted by name (UTF-8 byte order). Each entry is deflated, or
 * stored when deflate does not make it smaller. Throws for a name given twice and for an
 * archive that would need zip64.
 */
export function writeZip(entries: readonly ZipEntry[]): Buffer {
  const sorted = [...entries].map((e) => ({ ...e, raw: Buffer.from(e.name, "utf8") })).sort((a, b) => Buffer.compare(a.raw, b.raw));
  if (sorted.length > MAX16) throw new Error(`an archive of ${sorted.length} entries would need zip64`);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    if (i > 0 && Buffer.compare(sorted[i - 1].raw, e.raw) === 0) throw new Error(`the entry ${e.name} is given twice`);
    if (e.raw.length > MAX16) throw new Error(`the entry name ${e.name} is too long for a zip`);
    if (e.bytes.length >= MAX32) throw new Error(`the entry ${e.name} would need zip64`);
    const deflated = deflateRawSync(e.bytes, { level: 9 });
    const method = deflated.length < e.bytes.length ? 8 : 0;
    const data = method === 8 ? deflated : e.bytes;
    const crc = crc32(e.bytes);
    const local = Buffer.alloc(LOCAL_SIZE);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(VERSION_NEEDED, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(e.bytes.length, 22);
    local.writeUInt16LE(e.raw.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(CENTRAL_SIZE);
    central.writeUInt32LE(CENTRAL_SIG, 0);
    central.writeUInt16LE(VERSION_MADE_BY, 4);
    central.writeUInt16LE(VERSION_NEEDED, 6);
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(e.bytes.length, 24);
    central.writeUInt16LE(e.raw.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(((e.executable ? 0o100755 : 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, e.raw, data);
    centrals.push(central, e.raw);
    offset += LOCAL_SIZE + e.raw.length + data.length;
    if (offset >= MAX32) throw new Error("the archive would need zip64: it passes 4 GiB");
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  if (offset + centralSize >= MAX32) throw new Error("the archive would need zip64: it passes 4 GiB");
  const end = Buffer.alloc(END_SIZE);
  end.writeUInt32LE(END_SIG, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** Why the entry name `name` is unsafe, else null: empty, absolute, a backslash or a `..` component. */
function nameProblem(name: string): string | null {
  if (name === "") return "an entry has an empty name";
  if (name.startsWith("/")) return `entry '${name}' is an absolute path`;
  if (name.includes("\\")) return `entry '${name}' holds a backslash`;
  if (name.split("/").includes("..")) return `entry '${name}' has an unsafe path: it contains a '..' component`;
  if (name.includes("\0")) return `entry '${name}' holds a NUL byte`;
  return null;
}

/** `name` with empty and `.` segments dropped: `./a//b` is `a/b`. */
function normalizedName(name: string): string {
  return name
    .split("/")
    .filter((s) => s !== "" && s !== ".")
    .join("/");
}

interface CentralEntry {
  raw: Buffer;
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressed: number;
  size: number;
  offset: number;
  mode: number;
}

/**
 * Every file entry of the archive `bytes`, in central-directory order, with names normalized
 * (`./` and empty segments dropped). A folder entry (`name/`) is skipped. Refused, with the
 * first reason, for anything a preset archive may not hold.
 */
export function readZip(bytes: Buffer, opts: { maxTotalBytes?: number } = {}): ZipRead {
  const refuse = (problem: string): ZipRead => ({ ok: false, problem });
  const max = opts.maxTotalBytes ?? maxDecompressedBytes();

  // The end-of-central-directory record: the last signature whose comment reaches the end.
  let end = -1;
  for (let i = bytes.length - END_SIZE; i >= 0 && i >= bytes.length - END_SIZE - MAX16; i--) {
    if (bytes.readUInt32LE(i) === END_SIG && i + END_SIZE + bytes.readUInt16LE(i + 20) === bytes.length) {
      end = i;
      break;
    }
  }
  if (end < 0) return refuse("it is not a zip archive: it has no end of central directory record");
  if (end >= 20 && bytes.readUInt32LE(end - 20) === ZIP64_LOCATOR_SIG) return refuse("it is a zip64 archive, which a preset may not be");
  const disk = bytes.readUInt16LE(end + 4);
  const centralDisk = bytes.readUInt16LE(end + 6);
  const onDisk = bytes.readUInt16LE(end + 8);
  const count = bytes.readUInt16LE(end + 10);
  const centralSize = bytes.readUInt32LE(end + 12);
  const centralOffset = bytes.readUInt32LE(end + 16);
  if (count === MAX16 || centralSize === MAX32 || centralOffset === MAX32) return refuse("it is a zip64 archive, which a preset may not be");
  if (disk !== 0 || centralDisk !== 0 || onDisk !== count) return refuse("it spans several disks");
  if (centralOffset + centralSize > end) return refuse("its central directory lies outside the archive");

  const central: CentralEntry[] = [];
  let at = centralOffset;
  for (let i = 0; i < count; i++) {
    if (at + CENTRAL_SIZE > centralOffset + centralSize || bytes.readUInt32LE(at) !== CENTRAL_SIG) return refuse(`its central directory is broken at entry ${i + 1}`);
    const madeBy = bytes.readUInt16LE(at + 4);
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16);
    const compressed = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const external = bytes.readUInt32LE(at + 38);
    const offset = bytes.readUInt32LE(at + 42);
    const next = at + CENTRAL_SIZE + nameLength + extraLength + commentLength;
    if (next > centralOffset + centralSize) return refuse(`its central directory is broken at entry ${i + 1}`);
    const raw = bytes.subarray(at + CENTRAL_SIZE, at + CENTRAL_SIZE + nameLength);
    const name = raw.toString("utf8");
    const extra = bytes.subarray(at + CENTRAL_SIZE + nameLength, at + CENTRAL_SIZE + nameLength + extraLength);
    at = next;
    if (flags & 1) return refuse(`entry '${name}' is encrypted`);
    if (compressed === MAX32 || size === MAX32 || offset === MAX32 || hasZip64Extra(extra)) return refuse(`entry '${name}' uses zip64, which a preset may not`);
    if (method !== 0 && method !== 8) return refuse(`entry '${name}' uses compression method ${method}; a preset entry is stored (0) or deflated (8)`);
    const why = nameProblem(name);
    if (why !== null) return refuse(why);
    // A unix mode is read only from an archive made on unix (host 3).
    const mode = madeBy >> 8 === 3 ? external >>> 16 : 0;
    const type = mode & S_IFMT;
    if (type === S_IFLNK) return refuse(`entry '${name}' is a symlink`);
    const folder = name.endsWith("/") || type === S_IFDIR;
    if (!folder && type !== 0 && type !== S_IFREG) return refuse(`entry '${name}' is not a regular file`);
    if (folder) continue;
    central.push({ raw: Buffer.from(raw), name, flags, method, crc, compressed, size, offset, mode });
  }

  const seen = new Map<string, string>();
  let total = 0;
  for (const c of central) {
    const normal = normalizedName(c.name);
    if (normal === "") return refuse(`entry '${c.name}' names no file`);
    const first = seen.get(normal);
    if (first !== undefined) return refuse(`entry '${c.name}' names the same path as entry '${first}'`);
    seen.set(normal, c.name);
    total += c.size;
    if (total > max) return refuse(`entry '${c.name}' takes its entries past the ${max}-byte decompression ceiling`);
  }

  const entries: ZipEntry[] = [];
  for (const c of central) {
    if (c.offset + LOCAL_SIZE > centralOffset || bytes.readUInt32LE(c.offset) !== LOCAL_SIG) return refuse(`entry '${c.name}' has no local header where the central directory says`);
    const flags = bytes.readUInt16LE(c.offset + 6);
    const method = bytes.readUInt16LE(c.offset + 8);
    const crc = bytes.readUInt32LE(c.offset + 14);
    const compressed = bytes.readUInt32LE(c.offset + 18);
    const size = bytes.readUInt32LE(c.offset + 22);
    const nameLength = bytes.readUInt16LE(c.offset + 26);
    const extraLength = bytes.readUInt16LE(c.offset + 28);
    const raw = bytes.subarray(c.offset + LOCAL_SIZE, c.offset + LOCAL_SIZE + nameLength);
    const disagree = (field: string): ZipRead => refuse(`entry '${c.name}': its local header and the central directory disagree on its ${field}`);
    if (!raw.equals(c.raw)) return disagree("name");
    if (method !== c.method) return disagree("compression method");
    if ((flags & 1) !== (c.flags & 1)) return disagree("encryption");
    // With a data descriptor (flag bit 3) the local header may leave the CRC and sizes at zero.
    const described = (flags & 0x08) !== 0;
    if (!described || crc !== 0 || compressed !== 0 || size !== 0) {
      if (crc !== c.crc) return disagree("CRC");
      if (compressed !== c.compressed) return disagree("compressed size");
      if (size !== c.size) return disagree("size");
    }
    const start = c.offset + LOCAL_SIZE + nameLength + extraLength;
    if (start + c.compressed > centralOffset) return refuse(`entry '${c.name}' runs past the end of its data`);
    const data = bytes.subarray(start, start + c.compressed);
    let content: Buffer;
    if (c.method === 0) {
      if (c.compressed !== c.size) return refuse(`entry '${c.name}' is stored, but its compressed and uncompressed sizes differ`);
      content = Buffer.from(data);
    } else {
      try {
        content = inflateRawSync(data, { maxOutputLength: Math.max(1, c.size) });
      } catch (err) {
        const tooLong = err instanceof RangeError || (err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE";
        return refuse(tooLong ? `entry '${c.name}' inflates past the size it declares` : `entry '${c.name}' does not inflate: ${(err as Error).message}`);
      }
    }
    if (content.length !== c.size) return refuse(`entry '${c.name}' inflates to ${content.length} bytes, not the ${c.size} it declares`);
    if (crc32(content) !== c.crc) return refuse(`entry '${c.name}' fails its CRC check`);
    entries.push({ name: normalizedName(c.name), bytes: content, executable: (c.mode & 0o111) !== 0 });
  }
  return { ok: true, entries };
}

/** Whether a central extra field holds a zip64 block (header id 1). */
function hasZip64Extra(extra: Buffer): boolean {
  let at = 0;
  while (at + 4 <= extra.length) {
    const id = extra.readUInt16LE(at);
    const size = extra.readUInt16LE(at + 2);
    if (id === 0x0001) return true;
    at += 4 + size;
  }
  return false;
}
