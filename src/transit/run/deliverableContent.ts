// What a deliverable's file held when a run attached it: the sha256 and size of
// its bytes, and on a git workspace the blob id of those bytes and the commit
// holding them (the workspace's HEAD, when HEAD has exactly those bytes at that
// path). The hash is all that reaches the board: the content itself is never
// copied anywhere, and nothing is written into a workspace or its repository.
//
// Recording never fails a run. Whatever goes wrong becomes a note on the row
// (`contentNote`, `commitNote`), so the verdict, the route and the result write
// are the same as they would be without it.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

import type { DeliverableContent } from "../board/index.js";
import type { WorkspaceFileCommit } from "../workspace/index.js";
import { resolveDeliverableUri } from "./postConditions.js";
import { errorMessage } from "../../util.js";

/** A file larger than this keeps only its size: nexus does not hash it. */
export const DELIVERABLE_HASH_MAX_BYTES = 64 * 1024 * 1024;

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const READ_CHUNK = 1024 * 1024;

export type DeliverableHash = { sha256: string; size: number } | { size: number; problem: string } | { problem: string };

/** A content row with nothing recorded, as a row attached before nexus kept content hashes reads. */
const EMPTY: DeliverableContent = { sha256: null, size: null, contentNote: null, gitBlob: null, gitCommit: null, commitNote: null };

function capText(maxBytes: number): string {
  return maxBytes % (1024 * 1024) === 0 ? `${maxBytes / (1024 * 1024)} MiB` : `${maxBytes} bytes`;
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : errorMessage(err);
}

/**
 * The sha256 and size of the regular file at `file`. A symbolic link,
 * directory, FIFO, socket or device is refused from `lstat` without being
 * opened; the file is then opened with `O_NOFOLLOW` (and `O_NONBLOCK`, so a
 * FIFO swapped in afterwards cannot hang it) and checked again with `fstat`.
 * A file over `maxBytes` gives its size and a problem. Never rejects.
 */
export async function hashDeliverableFile(file: string, opts: { maxBytes?: number } = {}): Promise<DeliverableHash> {
  const scanned = await scanFile(file, opts.maxBytes ?? DELIVERABLE_HASH_MAX_BYTES, false);
  return "sha256" in scanned ? { sha256: scanned.sha256, size: scanned.size } : scanned;
}

/**
 * `hashDeliverableFile`, keeping the bytes it hashed: what `deliverables
 * --show` prints, so the bytes printed are the bytes checked. Never rejects.
 */
export async function readDeliverableFile(
  file: string,
  opts: { maxBytes?: number } = {},
): Promise<{ sha256: string; size: number; bytes: Buffer } | { size: number; problem: string } | { problem: string }> {
  const scanned = await scanFile(file, opts.maxBytes ?? DELIVERABLE_HASH_MAX_BYTES, true);
  return "sha256" in scanned ? { sha256: scanned.sha256, size: scanned.size, bytes: scanned.bytes ?? Buffer.alloc(0) } : scanned;
}

async function scanFile(
  file: string,
  maxBytes: number,
  keep: boolean,
): Promise<{ sha256: string; size: number; bytes?: Buffer } | { size: number; problem: string } | { problem: string }> {
  const tooLarge = (size: number) => ({ size, problem: `larger than ${capText(maxBytes)}; nexus keeps its size only` });
  let st;
  try {
    st = await lstat(file);
  } catch (err) {
    if (errorCode(err) === "ENOENT" || errorCode(err) === "ENOTDIR") return { problem: `${file} does not exist` };
    return { problem: `${file} could not be read (${errorCode(err)})` };
  }
  if (st.isSymbolicLink()) return { problem: `${file} is a symbolic link; nexus does not follow it` };
  if (st.isDirectory()) return { problem: `${file} is a directory, not a file` };
  if (!st.isFile()) return { problem: `${file} is not a regular file` };
  if (st.size > maxBytes) return tooLarge(st.size);

  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if (errorCode(err) === "ELOOP") return { problem: `${file} is a symbolic link; nexus does not follow it` };
    if (errorCode(err) === "ENOENT") return { problem: `${file} does not exist` };
    return { problem: `${file} could not be read (${errorCode(err)})` };
  }
  try {
    const fst = await handle.stat();
    if (!fst.isFile()) return { problem: `${file} is not a regular file` };
    if (fst.size > maxBytes) return tooLarge(fst.size);
    const hash = createHash("sha256");
    const chunks: Buffer[] = [];
    let size = 0;
    let buffer = Buffer.alloc(Math.min(READ_CHUNK, maxBytes + 1));
    for (;;) {
      // A kept chunk keeps its buffer: the next read gets a new one.
      if (keep && chunks.length > 0) buffer = Buffer.alloc(buffer.length);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      size += bytesRead;
      if (size > maxBytes) return tooLarge(size);
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      if (keep) chunks.push(chunk);
    }
    return { sha256: hash.digest("hex"), size, ...(keep ? { bytes: Buffer.concat(chunks) } : {}) };
  } catch (err) {
    return { problem: `${file} could not be read (${errorCode(err)})` };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** `file`'s path relative to `dir`, `/`-separated, when it lies strictly inside it; else null. */
function insidePath(dir: string, file: string): string | null {
  const rel = path.relative(dir, file);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

/**
 * A deliverable's path relative to `workspace` (`/`-separated), by the same
 * rules `recordDeliverableContent` finds its commit with: the uri resolved as
 * post_conditions resolve it, then both real paths compared. Null for a URL,
 * a file outside the workspace, no workspace, or a path that cannot be
 * resolved (a missing file). Never rejects.
 */
export async function deliverableWorkspacePath(uri: string, workspace: string | null): Promise<string | null> {
  if (workspace === null) return null;
  if (SCHEME.test(uri) && !uri.startsWith("file://")) return null;
  const resolved = resolveDeliverableUri(uri, workspace);
  if ("problem" in resolved) return null;
  try {
    return insidePath(await realpath(workspace), await realpath(resolved.path));
  } catch {
    return null;
  }
}

export interface RecordDeliverableContentInput {
  uri: string;
  /** The producing run's workspace; null when the stage runs without one. */
  workspace: string | null;
  /**
   * The workspace provider's `fileCommit` for the producing workspace, given a
   * path relative to it; null when the stage has no workspace provider. A
   * null result means the provider keeps no history (tmpdir).
   */
  fileCommit: ((relPath: string) => Promise<WorkspaceFileCommit | null>) | null;
  maxBytes?: number;
}

/**
 * What a deliverable's file holds now, for its row: the hash and size, and
 * from `fileCommit` the blob and commit, each with the note that says why it
 * is missing. Never rejects.
 */
export async function recordDeliverableContent(input: RecordDeliverableContentInput): Promise<DeliverableContent> {
  try {
    return await record(input);
  } catch (err) {
    return { ...EMPTY, contentNote: `could not be recorded: ${errorMessage(err)}` };
  }
}

async function record(input: RecordDeliverableContentInput): Promise<DeliverableContent> {
  const { uri, workspace } = input;
  if (SCHEME.test(uri) && !uri.startsWith("file://")) return { ...EMPTY, contentNote: "a URL, not a local file" };
  const resolved = resolveDeliverableUri(uri, workspace);
  if ("problem" in resolved) return { ...EMPTY, contentNote: resolved.problem };

  const hashed = await hashDeliverableFile(resolved.path, input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes });
  if (!("sha256" in hashed)) {
    return { ...EMPTY, size: "size" in hashed ? hashed.size : null, contentNote: hashed.problem };
  }
  const content: DeliverableContent = { ...EMPTY, sha256: hashed.sha256, size: hashed.size };

  if (workspace === null) return { ...content, commitNote: "no commit: the stage runs without a workspace" };
  if (input.fileCommit === null) return { ...content, commitNote: "no commit: the workspace keeps no history" };
  let rel: string | null;
  try {
    rel = insidePath(await realpath(workspace), await realpath(resolved.path));
  } catch (err) {
    return { ...content, commitNote: `no commit: ${errorCode(err)}` };
  }
  if (rel === null) return { ...content, commitNote: "outside the workspace" };
  try {
    const found = await input.fileCommit(rel);
    if (found === null) return { ...content, commitNote: "no commit: the workspace keeps no history" };
    return { ...content, gitBlob: found.blob, gitCommit: found.commit, commitNote: found.note };
  } catch (err) {
    return { ...content, commitNote: errorMessage(err) };
  }
}
