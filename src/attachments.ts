// Images a capsule's tool calls return. An `artifact` frame lists them under
// `attachments` as `{mediaType, sizeBytes, sha256, url}` (murmur's streaming-protocol.md):
// no file path and no size in pixels, only where the door serves the bytes. So nexus
// fetches each one from the door — with the door token when the door needs one — and keeps
// it in a cache folder named by its sha256, where the row can point and a viewer can open it.
//
// On a `transport: process` capsule `attachments` is always `[]`: the runtime stores
// nothing, so there is nothing to fetch and no image line.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { capsuleUrl } from "murmur-sdk-ts";
import { doorTokenTransportRefusal, urlDoorToken } from "./doorToken.js";
import { imageDimensions } from "./imageDimensions.js";
import { isRecord, sha256Hex } from "./util.js";

type AttachmentMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export const ATTACHMENT_MEDIA_TYPES: readonly AttachmentMediaType[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** One image an artifact frame lists, exactly as the frame carries it once validated. */
export interface AttachmentRef {
  mediaType: AttachmentMediaType;
  sizeBytes: number;
  sha256: string;
  /** `/attachments/<task-id>/<sha256>`, relative to the door. */
  url: string;
}

export type AttachmentStatus =
  | { state: "unfetched" }
  | { state: "fetching" }
  | { state: "ready"; path: string; width?: number; height?: number }
  | { state: "failed"; reason: string };

/** The cache file's extension for each media type. */
const EXTENSIONS: Record<AttachmentMediaType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

const SHA256_RE = /^[0-9a-f]{64}$/;

/** The largest attachment fetched. */
const DEFAULT_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
/** What the cache folder is pruned to after each write, oldest first. */
const ATTACHMENT_CACHE_LIMIT_BYTES = 256 * 1024 * 1024;
/** How long one fetch may take. */
const ATTACHMENT_FETCH_TIMEOUT_MS = 15_000;

/** The entry as an AttachmentRef, or null when any field is not what murmur sends. */
export function readAttachment(value: unknown): AttachmentRef | null {
  if (!isRecord(value)) return null;
  const { mediaType, sizeBytes, sha256, url } = value;
  if (typeof url !== "string" || !url.startsWith("/attachments/") || url.includes("//") || /^[a-z][a-z0-9+.-]*:/i.test(url)) return null;
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) return null;
  if (typeof mediaType !== "string" || !(ATTACHMENT_MEDIA_TYPES as readonly string[]).includes(mediaType)) return null;
  if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return null;
  return { mediaType: mediaType as AttachmentMediaType, sizeBytes, sha256, url };
}

/**
 * The valid attachments of an artifact frame's raw object, in order. An entry that is not
 * exactly what murmur sends — a url off the door's `/attachments/` route, a sha256 that is
 * not 64 lowercase hex, a media type outside the four, a size that is not a whole number
 * of bytes — is dropped, and the rest are kept.
 */
export function readAttachments(raw: Record<string, unknown> | undefined | null): AttachmentRef[] {
  const list = raw?.attachments;
  if (!Array.isArray(list)) return [];
  const refs: AttachmentRef[] = [];
  for (const entry of list) {
    const ref = readAttachment(entry);
    if (ref) refs.push(ref);
  }
  return refs;
}

/** `<home>/.nexus/attachments`, where fetched images are kept. */
export function defaultAttachmentsDir(home = os.homedir()): string {
  return path.join(home, ".nexus", "attachments");
}

/** The cache file for `ref` in `cacheDir`: `<sha256>.<ext>`. */
export function attachmentCachePath(cacheDir: string, ref: AttachmentRef): string {
  return path.join(cacheDir, `${ref.sha256}.${EXTENSIONS[ref.mediaType]}`);
}

/** Why an attachment was not fetched. `reason` is what its row says; `message` may say more. */
export class AttachmentFetchError extends Error {
  constructor(readonly reason: string, message = reason) {
    super(message);
    this.name = "AttachmentFetchError";
  }
}

interface FetchedAttachment {
  path: string;
  width?: number;
  height?: number;
}

interface FetchAttachmentOptions {
  /** The capsule's door, as `CapsuleHandle.url` holds it. */
  doorUrl: string;
  /** The door token, when the door needs one. Never written anywhere. */
  token?: string;
  ref: AttachmentRef;
  cacheDir: string;
  fetchImpl?: typeof fetch;
  maxBytes?: number;
}

function fetched(file: string, bytes: Uint8Array): FetchedAttachment {
  const dims = imageDimensions(bytes);
  return dims ? { path: file, width: dims.width, height: dims.height } : { path: file };
}

/** Reads `res`'s body, refusing it once it passes `maxBytes`. */
async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new AttachmentFetchError(`it is larger than ${formatAttachmentSize(maxBytes)}`);
  }
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new AttachmentFetchError(`it is larger than ${formatAttachmentSize(maxBytes)}`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/** Removes the oldest cache files until the folder holds at most `limit` bytes, never `keep`. */
function pruneCache(cacheDir: string, keep: string, limit: number): void {
  let entries: { file: string; size: number; mtimeMs: number }[];
  try {
    entries = fs.readdirSync(cacheDir).flatMap((name) => {
      const file = path.join(cacheDir, name);
      try {
        const stat = fs.statSync(file);
        return stat.isFile() ? [{ file, size: stat.size, mtimeMs: stat.mtimeMs }] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return;
  }
  let total = entries.reduce((sum, e) => sum + e.size, 0);
  if (total <= limit) return;
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const entry of entries) {
    if (total <= limit) break;
    if (entry.file === keep) continue;
    try {
      fs.unlinkSync(entry.file);
      total -= entry.size;
    } catch {
      // Gone already, or not ours to remove.
    }
  }
}

/**
 * Fetches `ref` from the door into `cacheDir` and returns where it is, with its size in
 * pixels when its header could be read. A cached file whose bytes still match its sha256
 * is used without asking the door. The token goes only to the door's own origin, and only
 * where `doorTokenTransportRefusal` allows: a refusal is thrown before any request.
 */
export async function fetchAttachment(opts: FetchAttachmentOptions): Promise<FetchedAttachment> {
  const { ref, cacheDir } = opts;
  const file = attachmentCachePath(cacheDir, ref);
  try {
    const cached = await fs.promises.readFile(file);
    if (sha256Hex(cached) === ref.sha256) return fetched(file, cached);
    await fs.promises.unlink(file).catch(() => {});
  } catch {
    // Not cached.
  }

  let door: URL;
  let target: URL;
  try {
    door = new URL(capsuleUrl(opts.doorUrl));
    target = new URL(ref.url, door);
  } catch {
    throw new AttachmentFetchError("the capsule's door address does not parse");
  }
  if (target.origin !== door.origin) throw new AttachmentFetchError("its address is not on the capsule's door");

  const headers: Record<string, string> = {};
  if (opts.token) {
    const refusal = doorTokenTransportRefusal(door.href, urlDoorToken("record", opts.token));
    if (refusal) {
      throw new AttachmentFetchError("the door token would go over plain http to a host that is not this machine", refusal);
    }
    headers.authorization = `Bearer ${opts.token}`;
  }

  let res: Response;
  try {
    res = await (opts.fetchImpl ?? fetch)(target, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(ATTACHMENT_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new AttachmentFetchError(`the door did not answer in ${ATTACHMENT_FETCH_TIMEOUT_MS / 1000} s`);
    }
    throw new AttachmentFetchError("the door could not be reached");
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    if (res.status === 401 || res.status === 403) throw new AttachmentFetchError("the door refused the token");
    if (res.status === 404) throw new AttachmentFetchError("no longer served by the capsule");
    throw new AttachmentFetchError(`the door answered ${res.status}`);
  }

  let bytes: Uint8Array;
  try {
    bytes = await readCapped(res, opts.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES);
  } catch (err) {
    if (err instanceof AttachmentFetchError) throw err;
    throw new AttachmentFetchError("the door stopped sending it");
  }
  if (sha256Hex(bytes) !== ref.sha256) throw new AttachmentFetchError("the bytes do not match their sha256");

  let temp: string | undefined;
  try {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(cacheDir, 0o700);
    temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, bytes, { mode: 0o600 });
    fs.renameSync(temp, file);
    temp = undefined;
  } catch (err) {
    if (temp) fs.rmSync(temp, { force: true });
    throw new AttachmentFetchError(`it could not be saved (${err instanceof Error && "code" in err ? String(err.code) : "write failed"})`);
  }
  pruneCache(cacheDir, file, ATTACHMENT_CACHE_LIMIT_BYTES);
  return fetched(file, bytes);
}

/** Where a store fetches from: the door of the capsule on screen, and its token. */
interface AttachmentDoor {
  url: string | undefined;
  token?: string;
}

interface AttachmentStoreOptions {
  cacheDir: string;
  /** Read at each fetch, so a store follows the capsule the window is connected to. */
  door: () => AttachmentDoor;
  fetchImpl?: typeof fetch;
  maxBytes?: number;
}

/**
 * Every attachment the window has seen, by sha256, with a queue that fetches them one at a
 * time. A live attachment is queued as its frame arrives; one from saved history waits
 * until it is opened, since the door that served it may be gone.
 */
export class AttachmentStore {
  private readonly statuses = new Map<string, AttachmentStatus>();
  private readonly waiting = new Map<string, Promise<AttachmentStatus>>();
  private chain: Promise<unknown> = Promise.resolve();
  /** Told after any status changes. */
  onChange: (() => void) | null = null;

  constructor(private readonly opts: AttachmentStoreOptions) {}

  status(sha256: string): AttachmentStatus {
    return this.statuses.get(sha256) ?? { state: "unfetched" };
  }

  /** Queues `ref` for fetching unless it is fetched, being fetched, or failed. */
  queue(ref: AttachmentRef): void {
    const state = this.status(ref.sha256).state;
    if (state !== "unfetched") return;
    void this.ensure(ref);
  }

  /**
   * Fetches `ref` now if it is not ready, waiting its turn in the queue, and resolves with
   * how that went. A failed one is tried again: opening it is asking again.
   */
  ensure(ref: AttachmentRef): Promise<AttachmentStatus> {
    const current = this.status(ref.sha256);
    if (current.state === "ready") return Promise.resolve(current);
    const pending = this.waiting.get(ref.sha256);
    if (pending) return pending;
    this.set(ref.sha256, { state: "fetching" });
    const run = this.chain.then(() => this.fetchOne(ref));
    this.chain = run.catch(() => {});
    this.waiting.set(ref.sha256, run);
    return run;
  }

  /** Resolves once nothing is queued. */
  async idle(): Promise<void> {
    for (;;) {
      const chain = this.chain;
      await chain;
      if (chain === this.chain) return;
    }
  }

  private async fetchOne(ref: AttachmentRef): Promise<AttachmentStatus> {
    let status: AttachmentStatus;
    const door = this.opts.door();
    if (!door.url) {
      status = { state: "failed", reason: "no capsule door to fetch it from" };
    } else {
      try {
        const got = await fetchAttachment({
          doorUrl: door.url,
          token: door.token,
          ref,
          cacheDir: this.opts.cacheDir,
          fetchImpl: this.opts.fetchImpl,
          maxBytes: this.opts.maxBytes,
        });
        status = { state: "ready", ...got };
      } catch (err) {
        status = { state: "failed", reason: err instanceof AttachmentFetchError ? err.reason : "it could not be fetched" };
      }
    }
    this.waiting.delete(ref.sha256);
    this.set(ref.sha256, status);
    return status;
  }

  private set(sha256: string, status: AttachmentStatus): void {
    this.statuses.set(sha256, status);
    this.onChange?.();
  }
}

/**
 * A byte count as an image line shows it: 1024-based like the tool rows' `formatInputSize`
 * (`512 B`, `3.1 KB`, `6.7 MB`), without a trailing `.0` (`182 KB`). Kept here rather than
 * imported, so the resume path that loads presentation history reaches no component.
 */
function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, Math.floor(bytes))} B`;
  const kb = bytes / 1024;
  const text = kb < 1024 ? `${kb.toFixed(1)} KB` : `${(kb / 1024).toFixed(1)} MB`;
  return text.replace(/\.0 /, " ");
}

/** `path` with the home folder written `~`. */
function homePath(file: string, home: string): string {
  if (home && (file === home || file.startsWith(home.endsWith(path.sep) ? home : home + path.sep))) {
    return "~" + file.slice(home.replace(/[\\/]+$/, "").length);
  }
  return file;
}

/**
 * The one line an attachment draws under its tool row, in every state. Given a `width` it
 * does not fit, a ready line keeps the file's name and shortens its folder to `…`.
 */
export function attachmentLine(ref: AttachmentRef, status: AttachmentStatus, home = os.homedir(), width?: number): string {
  const size = formatAttachmentSize(ref.sizeBytes);
  switch (status.state) {
    case "ready": {
      const dims = status.width && status.height ? `${status.width}x${status.height} · ` : "";
      const shown = homePath(status.path, home);
      const line = `image · ${dims}${size} · ${shown}`;
      if (width === undefined || line.length <= width) return line;
      const root = shown.startsWith("~") ? "~" : "";
      return `image · ${dims}${size} · ${root}${path.sep}…${path.sep}${path.basename(status.path)}`;
    }
    case "fetching":
      return `image · ${size} · fetching…`;
    case "failed":
      return `image · ${size} · not fetched: ${status.reason}`;
    case "unfetched":
      return `image · ${size} · sha ${ref.sha256.slice(0, 8)}`;
  }
}
