import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { commandActor } from "../actor.js";
import { BoardError, CONTENT_SCHEMA, boardPaths, openBoard, readContentHead, utcMinuteOf, type BoardService } from "../board/index.js";
import { commandHistory, workspaceProjectRefusal, type TransitCliIo } from "../command.js";
import { refuse } from "../json.js";
import { formatIssue, loadPreset, parseAddress, PresetLoadError, type Preset, providerAt } from "../preset/index.js";
import { createWorkspaceProvider, GitCloneProvider, readPackRecord, type WorkspaceHandle } from "../workspace/index.js";
import { cardCounts, labelled } from "./backup.js";
import { copyFileTo, isWithin, loginUser, lstatOrNull, makeDirs, realPathOfMaybe } from "./files.js";
import {
  BackupManifestError,
  appendRestored,
  hashFile,
  readBackupManifest,
  readRestored,
  verifyBackupFiles,
  type BackupManifest,
  type RestoreEntry,
} from "./manifest.js";
import { errorMessage, line } from "../../util.js";

// `nexus transit board restore <dir>`: puts a board backup (./manifest.ts) back in a
// project folder that has no board, on this host or another, under this HOME. Every check
// runs before anything is written; a refusal leaves the project as it was. The content is
// copied in and checked against the backup's head and commit count; missing process and
// script files are written; each carried clone goes into this host's git-clone shelf, so
// the card's next run rebuilds it; a `board-restored` entry goes in the board log. A
// failure part way removes what this call wrote.

interface RestoreOptions {
  /** The project folder, absolute. */
  projectDir: string;
  /** The backup folder, absolute. */
  dir: string;
  reason: string | null;
}

/** At most this many differing files are named in a refusal. */
const DIFFERENT_LIST_LIMIT = 5;

/** One file of the backup and where it goes in the project. */
interface Placed {
  /** In the backup, `/` separated. */
  from: string;
  /** Absolute, in the project. */
  to: string;
  /** Shown in messages: relative to the project. */
  shown: string;
  mode: number;
  state: "missing" | "identical" | "different";
}

/** A carried card's work and where it goes on this host. */
interface Receiving {
  cardId: string;
  number: number;
  provider: GitCloneProvider;
  handle: WorkspaceHandle;
}

/** Whether the target of a file to write can take it: each existing parent is a real folder. */
function parentsAreFolders(projectDir: string, to: string): boolean {
  let at = path.dirname(to);
  while (isWithin(at, projectDir) && at !== projectDir) {
    const st = lstatOrNull(at);
    if (st !== null && !st.isDirectory()) return false;
    at = path.dirname(at);
  }
  return true;
}

/** Each process and script file of the backup, against what the project holds there. */
function placeFiles(m: BackupManifest, transitDir: string, projectDir: string): Placed[] {
  const placed: Placed[] = [];
  for (const f of m.files) {
    let rel: string;
    if (f.path.startsWith("transit/")) rel = f.path.slice("transit/".length);
    else if (f.path.startsWith("scripts/")) rel = f.path;
    else continue;
    const to = path.join(transitDir, ...rel.split("/"));
    const isScript = f.path.startsWith("scripts/");
    const mode = isScript ? 0o600 : (f.mode ?? 0o644) & 0o777;
    const st = lstatOrNull(to);
    let state: Placed["state"];
    if (st === null) state = parentsAreFolders(projectDir, to) ? "missing" : "different";
    else if (!st.isFile()) state = "different";
    else state = st.size === f.size && hashFile(to).sha256 === f.sha256 ? "identical" : "different";
    placed.push({ from: f.path, to, shown: path.relative(projectDir, to), mode, state });
  }
  return placed;
}

/** The board id of the content file at `file`, read from a scratch copy so the file itself is never opened; null when it cannot be read. */
function boardIdOf(file: string): string | null {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-restore-check-"));
  try {
    fs.copyFileSync(file, path.join(scratch, "content.doltlite"));
    return readContentHead(path.join(scratch, "content.doltlite")).boardId;
  } catch {
    return null;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Runs `nexus transit board restore`. Resolves with the exit code: 0 done, 1 refused or failed. */
export async function restoreBackup(io: TransitCliIo, opts: RestoreOptions): Promise<number> {
  const { projectDir, dir } = opts;
  const fail = (lines: readonly string[]): number => {
    for (const text of lines) refuse(io, "failed", `nexus transit board restore: ${text}`);
    line(io.stderr, "nothing was restored");
    return 1;
  };

  // 1. The project and the backup.
  if (!lstatOrNull(projectDir)?.isDirectory()) return fail([`there is no project folder at ${projectDir}`]);
  const notProject = workspaceProjectRefusal(projectDir);
  if (notProject !== null) return fail([notProject]);
  let m: BackupManifest;
  try {
    m = readBackupManifest(dir);
  } catch (err) {
    if (err instanceof BackupManifestError) return fail([`${dir} is not a board backup: ${err.message}`]);
    throw err;
  }
  const damaged = verifyBackupFiles(dir, m);
  if (damaged !== null) return fail([`the backup at ${dir} is damaged: ${damaged}`]);
  if (m.contentSchema > CONTENT_SCHEMA) {
    return fail([`the backup was taken by a newer nexus (content schema ${m.contentSchema}, this nexus reads ${CONTENT_SCHEMA}); upgrade nexus here first`]);
  }
  const paths = boardPaths(projectDir);
  if (lstatOrNull(paths.contentFile) !== null) {
    return fail([`${projectDir} already has a board (${boardIdOf(paths.contentFile) ?? "a board"}); restore into a project with no board`]);
  }
  const realProject = fs.realpathSync(projectDir);
  const realDir = fs.realpathSync(dir);
  if (isWithin(realDir, realPathOfMaybe(paths.transitDir))) return fail([`${dir} is inside this project's board folder`]);

  // 2. Process and script files: written where missing, kept where identical, refused where different.
  const placed = placeFiles(m, paths.transitDir, projectDir);
  const different = placed.filter((p) => p.state === "different");
  if (different.length > 0) {
    const shown = different.slice(0, DIFFERENT_LIST_LIMIT).map((p) => p.shown);
    const more = different.length > DIFFERENT_LIST_LIMIT ? ` and ${different.length - DIFFERENT_LIST_LIMIT} more` : "";
    return fail([
      `${different.length} file${different.length === 1 ? "" : "s"} here differ${different.length === 1 ? "s" : ""} from the backup's: ${shown.join(", ")}${more}; ` +
        "make this checkout match the one the backup came from, or move these files away",
    ]);
  }

  // 3. Each carried clone's place on this host: its provider, as the board's preset makes it here.
  const receiving: Receiving[] = [];
  if (m.work.length > 0) {
    const ownPreset = path.join(paths.transitDir, "preset.yaml");
    const backupPreset = path.join(dir, "transit", "preset.yaml");
    const presetFile = lstatOrNull(backupPreset)?.isFile() ? backupPreset : ownPreset;
    let preset: Preset;
    try {
      preset = (await loadPreset(presetFile)).preset;
    } catch (err) {
      if (err instanceof PresetLoadError) return fail([...err.issues.map(formatIssue), `the preset ${presetFile} did not load`]);
      throw err;
    }
    const problems: string[] = [];
    for (const w of m.work) {
      const { stage: stageName, track } = parseAddress(w.address);
      const stage = preset.stages.find((s) => s.name === stageName);
      if (stage === undefined) {
        problems.push(`card ${w.number}'s work was made at ${w.address}, which the preset does not have`);
        continue;
      }
      const spec = providerAt(stage, track);
      if (spec.type !== "git-clone") {
        problems.push(`card ${w.number}'s work was made by a git-clone provider at ${w.address}, and the preset gives it ${spec.type} here`);
        continue;
      }
      let provider: GitCloneProvider;
      try {
        const made = await createWorkspaceProvider({ type: spec.type, config: spec.config }, { projectDir });
        if (!(made instanceof GitCloneProvider)) throw new Error(`it made no git-clone provider`);
        provider = made;
      } catch (err) {
        problems.push(`card ${w.number}'s git-clone provider at ${w.address} cannot be made here: ${errorMessage(err)}`);
        continue;
      }
      try {
        const pack = readPackRecord(path.join(dir, w.record), w.cardId);
        if (pack.branch !== provider.branchFor(w.cardId)) {
          problems.push(`card ${w.number}'s clone is on branch ${pack.branch}, and this board's provider names it ${provider.branchFor(w.cardId)}`);
          continue;
        }
      } catch (err) {
        problems.push(`card ${w.number}: ${errorMessage(err)}`);
        continue;
      }
      const handle = provider.locate({ cardId: w.cardId, stage: w.address });
      let state: string;
      try {
        state = (await provider.describe(handle)).state;
      } catch (err) {
        state = `unreadable: ${errorMessage(err)}`;
      }
      if (state !== "absent") {
        problems.push(`card ${w.number}'s workspace ${handle.path} is not empty here (${state}); move it away first`);
        continue;
      }
      receiving.push({ cardId: w.cardId, number: w.number, provider, handle });
    }
    if (problems.length > 0) return fail(problems);
  }

  // 4–5. Write, open, check and log; a failure takes back what was written.
  const undo = new Undo(paths.dir, paths.gitignoreFile);
  let board: BoardService | null = null;
  let event: { earlier: RestoreEntry[] };
  try {
    for (const p of placed) {
      if (p.state !== "missing") continue;
      undo.dirs(makeDirs(path.dirname(p.to), p.from.startsWith("scripts/") ? 0o700 : 0o755));
      copyFileTo(path.join(dir, ...p.from.split("/")), p.to, p.mode);
      undo.file(p.to);
    }
    for (const r of receiving) {
      await r.provider.receiveWork(r.handle, path.join(dir, "work"));
      undo.received(r);
    }
    undo.dirs(makeDirs(paths.dir, 0o755));
    const staging = path.join(paths.dir, `.restore-${process.pid}-${randomBytes(4).toString("hex")}`);
    fs.mkdirSync(staging, { mode: 0o700 });
    try {
      const staged = path.join(staging, "content.doltlite");
      copyFileTo(path.join(dir, "content.doltlite"), staged, 0o644);
      if (lstatOrNull(paths.contentFile) !== null) throw new Error(`${paths.contentFile} appeared while the backup was being restored`);
      fs.renameSync(staged, paths.contentFile);
      undo.file(paths.contentFile);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }

    const actor = commandActor("board restore", io.actor);
    try {
      board = await openBoard({
        projectDir,
        mustExist: true,
        ...io.boardOptions,
        ...(io.clock === undefined ? {} : { clock: io.clock }),
        history: commandHistory("board restore", { actor: io.actor, reason: opts.reason }),
      });
    } catch (err) {
      throw err instanceof BoardError ? new Error(`the restored board does not open: ${err.message}`) : err;
    }
    const { commits } = await board.history();
    const matches =
      m.contentSchema === CONTENT_SCHEMA
        ? commits[0]?.hash === m.head && commits.length === m.commits
        : commits.some((c) => c.hash === m.head) && commits.length >= m.commits;
    if (!matches) {
      throw new Error(`the restored content is at ${commits[0]?.hash.slice(0, 8) ?? "nothing"} with ${commits.length} commits, not ${m.head.slice(0, 8)} with ${m.commits}`);
    }
    if ((await board.info()).boardId !== m.boardId) throw new Error(`the restored content is board ${(await board.info()).boardId}, not ${m.boardId}`);
    const earlier = readRestored(dir);
    await board.write((tx) =>
      tx.appendEvent({
        cardId: null,
        kind: "board-restored",
        payload: {
          from: m.from,
          backup: realDir,
          takenAt: m.takenAt,
          head: m.head,
          commits: m.commits,
          moved: m.move,
          earlierRestores: earlier,
          actor,
        },
        needsHuman: false,
      }),
    );
    event = { earlier };
  } catch (err) {
    await board?.close().catch(() => undefined);
    board = null;
    await undo.run();
    return fail([errorMessage(err)]);
  } finally {
    await board?.close();
  }

  // 7. The restore, recorded in the backup.
  const host = io.hostName ?? os.hostname();
  const now = (io.clock ?? Date.now)();
  try {
    appendRestored(dir, { host, user: loginUser(), dir: realProject, at: now });
  } catch (err) {
    line(io.stderr, `note: could not record this restore in ${dir}: ${errorMessage(err)}`);
  }

  // 8. What was done.
  const out = (text: string) => line(io.stdout, text);
  out(`restored board ${m.boardId} from ${m.from.host}:${m.from.dir} (backed up ${utcMinuteOf(m.takenAt)}) into ${projectDir}`);
  out(labelled("content", `head ${m.head.slice(0, 8)}, ${m.commits} commit${m.commits === 1 ? "" : "s"}`));
  out(labelled("cards", cardCounts(m.cards)));
  for (const r of receiving) out(labelled("work", `card ${r.number}: shelved here; its next run rebuilds its clone at ${r.handle.path}`));
  const scripts = placed.filter((p) => p.from.startsWith("scripts/"));
  const scriptCards = new Set(scripts.map((p) => p.from.split("/")[1])).size;
  out(labelled("logs", `${scriptCards} cards' script logs (${scripts.length} file${scripts.length === 1 ? "" : "s"})`));
  const processPlaced = placed.filter((p) => p.from.startsWith("transit/"));
  const written = processPlaced.filter((p) => p.state === "missing").length;
  out(labelled("process", `${written} written, ${processPlaced.length - written} already here`));
  out(
    labelled(
      "stays",
      `leases, subscribers, driver lock and chat holds stayed with ${m.from.host}:${m.from.dir}` +
        (m.subscribers.length === 0 ? "" : `; subscribe again here: ${m.subscribers.join(", ")}`),
    ),
  );
  if (!m.move) {
    line(io.stderr, `warning: ${m.from.host}:${m.from.dir} was still this board's home when the backup was taken and may still be running it; run only one copy`);
  }
  for (const e of event.earlier) {
    line(io.stderr, `warning: this backup was already restored at ${e.host}:${e.dir} on ${utcMinuteOf(e.at)}; that copy may still be running`);
  }
  return 0;
}

/** What a restore wrote, taken back in reverse when it fails part way. */
class Undo {
  private readonly files: string[] = [];
  private readonly made: string[] = [];
  private readonly shelved: Receiving[] = [];
  private readonly boardBefore: Set<string> | null;
  private readonly gitignoreBefore: boolean;

  constructor(
    private readonly boardDir: string,
    private readonly gitignore: string,
  ) {
    this.boardBefore = lstatOrNull(boardDir)?.isDirectory() ? new Set(fs.readdirSync(boardDir)) : null;
    this.gitignoreBefore = lstatOrNull(gitignore) !== null;
  }

  file(p: string): void {
    this.files.push(p);
  }

  dirs(first: string | null): void {
    if (first !== null) this.made.push(first);
  }

  received(r: Receiving): void {
    this.shelved.push(r);
  }

  async run(): Promise<void> {
    for (const r of this.shelved.reverse()) await r.provider.forgetShelved(r.handle).catch(() => undefined);
    for (const f of this.files.reverse()) fs.rmSync(f, { force: true });
    // What opening the board added beside the content: the lease file, lock files.
    if (this.boardBefore !== null && lstatOrNull(this.boardDir)?.isDirectory()) {
      for (const name of fs.readdirSync(this.boardDir)) if (!this.boardBefore.has(name)) fs.rmSync(path.join(this.boardDir, name), { recursive: true, force: true });
    }
    if (!this.gitignoreBefore) fs.rmSync(this.gitignore, { force: true });
    for (const d of this.made.reverse()) fs.rmSync(d, { recursive: true, force: true });
  }
}
