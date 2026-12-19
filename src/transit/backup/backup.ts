import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildInfo } from "../../buildInfo.js";
import { commandActor } from "../actor.js";
import {
  BoardError,
  CONTENT_SCHEMA,
  boardPaths,
  copyContentFile,
  movedOutMessage,
  openBoard,
  readContentHead,
  readMovedOut,
  removeMovedOut,
  takeContentWriteLock,
  writeMovedOut,
  type BoardPaths,
  type BoardService,
  type Card,
} from "../board/index.js";
import { commandHistory, workspaceProjectRefusal, type TransitCliIo } from "../command.js";
import { refuse } from "../json.js";
import {
  formatIssue,
  loadPreset,
  PresetLoadError,
  type Preset,
  type WorkspaceProvider as PresetWorkspaceProvider,
  providerAt,
} from "../preset/index.js";
import { providerKey } from "../preset/providerKey.js";
import { acquireDriverLock, daemonIdFor, DriverLockHeldError, presetProviders, type DriverLock } from "../run/index.js";
import { chatHolds } from "../run/chatHold.js";
import { createWorkspaceProvider, GitCloneProvider, type WorkspaceHandle, type WorkspaceProvider } from "../workspace/index.js";
import { cardScriptFiles, copyFileTo, isWithin, lockDownTree, loginUser, lstatOrNull, makeDirs, processFiles, realPathOfMaybe, type LeftOut } from "./files.js";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  listBackupFiles,
  writeBackupManifest,
  type BackupCard,
  type BackupFile,
  type BackupManifest,
  type BackupWork,
  type BackupWorkMode,
} from "./manifest.js";
import { errorMessage, line } from "../../util.js";

// `nexus transit board backup <dir> [--move]`: the board, its history, its cards' work
// and its process, written to one self-contained folder (./manifest.ts). Every check runs
// before anything is written to <dir>; a refusal leaves <dir> as it was. The source board
// changes in two ways only: a crashed driver's pending writes are committed, and with
// --move the copy is marked moved out (board/moved-out.json) while the content write lock
// is held, so a writer that waited on the lock refuses.

interface BackupOptions {
  /** The project folder, absolute. */
  projectDir: string;
  /** The backup folder, absolute. */
  dir: string;
  move: boolean;
  reason: string | null;
}

/** The order statuses are counted in on the `cards` line. */
const STATUS_ORDER = ["idle", "awaiting", "stalled", "blocked", "parked", "complete"];

/** `<n>: <k> <status>, …` for `cards`, in STATUS_ORDER, then any other status by name. */
export function cardCounts(cards: ReadonlyArray<{ status: string }>): string {
  const counts = new Map<string, number>();
  for (const card of cards) counts.set(card.status, (counts.get(card.status) ?? 0) + 1);
  const order = [...STATUS_ORDER, ...[...counts.keys()].filter((s) => !STATUS_ORDER.includes(s)).sort()];
  const parts = order.filter((s) => counts.has(s)).map((s) => `${counts.get(s)} ${s}`);
  return parts.length === 0 ? "0" : `${cards.length}: ${parts.join(", ")}`;
}

/** The label column every summary line starts with. */
export function labelled(label: string, text: string): string {
  return `${label.padEnd(10)} ${text}`;
}

/** A card's carried work: its provider, handle and address. */
interface Carried {
  card: Card;
  provider: GitCloneProvider;
  handle: WorkspaceHandle;
  address: string;
  key: string;
}

/** The first stage or track address, in preset order, whose provider is `spec`. */
function addressFor(preset: Preset, spec: PresetWorkspaceProvider): string {
  const key = providerKey(spec);
  for (const stage of preset.stages) {
    if (providerKey(providerAt(stage, null)) === key) return stage.name;
    if (stage.work.kind === "tracks") {
      for (const track of stage.work.tracks) if (providerKey(providerAt(stage, track.name)) === key) return `${stage.name}.${track.name}`;
    }
  }
  return preset.stages[0]?.name ?? "";
}

/** Runs `nexus transit board backup`. Resolves with the exit code: 0 done, 1 refused or failed. */
export async function takeBackup(io: TransitCliIo, opts: BackupOptions): Promise<number> {
  const { projectDir, dir, move } = opts;
  const fail = (lines: readonly string[]): number => {
    for (const text of lines) refuse(io, "failed", `nexus transit board backup: ${text}`);
    line(io.stderr, "nothing was backed up");
    return 1;
  };

  // 1. Where: the project, its board, and the backup folder.
  const notProject = workspaceProjectRefusal(projectDir);
  if (notProject !== null) return fail([notProject]);
  const paths = boardPaths(projectDir);
  if (!lstatOrNull(paths.contentFile)?.isFile()) return fail([`no board at ${projectDir}`]);
  const marker = readMovedOut(paths);
  if (marker !== null) return fail([movedOutMessage(marker)]);
  const dirSt = lstatOrNull(dir);
  if (dirSt !== null && !dirSt.isDirectory()) return fail([`${dir} is not a directory`]);
  if (dirSt !== null && fs.readdirSync(dir).length > 0) return fail([`${dir} is not empty`]);
  const realDir = realPathOfMaybe(dir);
  const realProject = fs.realpathSync(projectDir);
  if (isWithin(realDir, realPathOfMaybe(paths.transitDir))) return fail([`${dir} is inside the board's own folder`]);

  // 2. No driver while the backup is taken.
  const host = io.hostName ?? os.hostname();
  let lock: DriverLock;
  try {
    lock = acquireDriverLock({ paths }, { command: "board backup", daemonId: daemonIdFor(projectDir, host) });
  } catch (err) {
    if (err instanceof DriverLockHeldError) return fail([err.message]);
    throw err;
  }
  let board: BoardService | null = null;
  try {
    const actor = commandActor("board backup", io.actor);
    try {
      board = await openBoard({
        projectDir,
        mustExist: true,
        ...io.boardOptions,
        ...(io.clock === undefined ? {} : { clock: io.clock }),
        history: commandHistory("board backup", { actor: io.actor, reason: opts.reason }),
      });
    } catch (err) {
      if (err instanceof BoardError) return fail([err.message]);
      throw err;
    }
    const checked = await checkCards(board, projectDir, realDir);
    if ("problems" in checked) return fail(checked.problems);
    const { cards, carried, modes } = checked;

    // 5. A crashed driver's pending writes get a commit of their own.
    await board.commitPending();
    const subscribers = (await board.listSubscribers()).map((s) => s.name).sort();
    const info = await board.info();

    // From here on, a failure leaves <dir> as it was.
    const madeDir = dirSt === null ? makeDirs(dir, 0o700) : null;
    let marked = false;
    try {
      // 6. The cards' work.
      const workLines: string[] = [];
      const work: BackupWork[] = [];
      for (const c of carried) {
        const packed = await c.provider.packWork(c.handle, path.join(dir, "work"), { address: c.address });
        const r = packed.record;
        work.push({ cardId: c.card.cardId, number: c.card.number, address: c.address, kind: "git-clone", repo: `work/${c.card.cardId}.git`, record: `work/${c.card.cardId}.json` });
        const refs = Object.keys(r.refs).length;
        workLines.push(
          labelled(
            "work",
            `card ${c.card.number}: ${refs} ref${refs === 1 ? "" : "s"}, HEAD ${r.head.slice(0, 8)}${r.snapshot === null ? "" : ", uncommitted changes"} (${r.from === "present" ? "from its clone" : "from its shelf"})`,
          ),
        );
      }

      // 7. Script logs and deliverables files, card by card.
      const leftOut: LeftOut[] = [];
      const modeOf = new Map<string, number>();
      let scriptCards = 0;
      let scriptFiles = 0;
      for (const card of cards) {
        const found = cardScriptFiles(paths.transitDir, card.cardId);
        leftOut.push(...found.leftOut);
        if (found.files.length > 0) scriptCards++;
        for (const f of found.files) {
          copyFileTo(path.join(paths.transitDir, f.rel), path.join(dir, f.rel), 0o600);
          modeOf.set(f.rel, f.mode);
          scriptFiles++;
        }
      }

      // 8. The board's process files.
      const process = processFiles(paths.transitDir);
      leftOut.push(...process.leftOut);
      for (const f of process.files) {
        copyFileTo(path.join(paths.transitDir, f.rel), path.join(dir, "transit", f.rel), 0o600);
        modeOf.set(`transit/${f.rel}`, f.mode);
      }

      // 9. The content, under its write lock; with --move the marker too, before the lock goes.
      const takenAt = (io.clock ?? Date.now)();
      const copied = await copyContent(board, paths, path.join(dir, "content.doltlite"), (source) => {
        if (!move) return;
        writeMovedOut(paths, {
          kind: "moved",
          boardId: info.boardId,
          at: takenAt,
          actor,
          head: source.head,
          commits: source.commits,
          to: { host, user: loginUser(), dir: realDir },
          backup: realDir,
        });
        marked = true;
      });
      if ("problem" in copied) {
        cleanUp(dir, madeDir);
        if (marked) removeMovedOut(paths);
        return fail([copied.problem]);
      }

      // 10. Every file hashed, and the manifest last.
      lockDownTree(dir);
      const files: BackupFile[] = listBackupFiles(dir).map((f) => {
        const mode = modeOf.get(f.path);
        return mode === undefined ? f : { ...f, mode };
      });
      const manifest: BackupManifest = {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        boardId: info.boardId,
        takenAt,
        actor,
        move,
        from: { host, user: loginUser(), dir: realProject },
        nexusVersion: io.nexusVersion ?? buildInfo().version,
        contentSchema: CONTENT_SCHEMA,
        head: copied.head,
        commits: copied.commits,
        cards: cards.map((card): BackupCard => ({ cardId: card.cardId, number: card.number, title: card.title, stage: card.stage, status: card.status, work: modes.get(card.cardId) ?? "none" })),
        work,
        subscribers,
        files,
      };
      writeBackupManifest(dir, manifest);
      fs.chmodSync(path.join(dir, "backup.json"), 0o600);

      // 11. What was done.
      const out = (text: string) => line(io.stdout, text);
      out(`backed up board ${info.boardId} from ${host}:${projectDir} to ${dir}`);
      out(labelled("content", `head ${copied.head.slice(0, 8)}, ${copied.commits} commit${copied.commits === 1 ? "" : "s"}`));
      out(labelled("cards", cardCounts(cards)));
      for (const text of workLines) out(text);
      out(labelled("logs", `${scriptCards} cards' script logs (${scriptFiles} file${scriptFiles === 1 ? "" : "s"})`));
      out(labelled("process", `${process.files.length} file${process.files.length === 1 ? "" : "s"} under .nexus/transit`));
      for (const l of leftOut) out(labelled("left out", `${l.rel}: ${l.why}`));
      out(labelled("stays", `leases, subscribers${subscribers.length === 0 ? "" : ` (${subscribers.join(", ")})`}, driver lock, chat holds, this host's workspaces`));
      if (move) out(labelled("moved", `this copy is now read only; restore the backup where the board should run: nexus transit board restore ${dir}`));
      return 0;
    } catch (err) {
      cleanUp(dir, madeDir);
      if (marked) removeMovedOut(paths);
      return fail([errorMessage(err)]);
    }
  } finally {
    await board?.close();
    lock.release();
  }
}

/**
 * Step 3 and 4: refuses a card that runs or is held by a chat, loads the preset, and
 * sorts each card's workspaces under every provider of the preset into carried,
 * starting over or none; refuses what a backup cannot carry. Writes nothing.
 */
async function checkCards(
  board: BoardService,
  projectDir: string,
  realDir: string,
): Promise<{ problems: string[] } | { cards: Card[]; carried: Carried[]; modes: Map<string, BackupWorkMode> }> {
  const cards = await board.listCards({ includeArchived: true });
  const byId = new Map(cards.map((c) => [c.cardId, c]));
  const problems: string[] = [];
  for (const lease of await board.liveLeases()) {
    const n = byId.get(lease.cardId)?.number ?? lease.cardId;
    problems.push(`card ${n} is running at ${lease.track}; wait for it to finish, or stop it with nexus transit stop ${n}, then back up again`);
  }
  for (const [cardId, holder] of chatHolds(board)) {
    problems.push(`card ${byId.get(cardId)?.number ?? cardId} is held open by a nexus transit chat (pid ${holder.pid}); end it first`);
  }
  if (problems.length > 0) return { problems };

  const presetFile = path.join(projectDir, ".nexus", "transit", "preset.yaml");
  if (!fs.existsSync(presetFile)) return { problems: [`no preset at ${presetFile}; a backup needs the board's preset to find its cards' work`] };
  let preset: Preset;
  try {
    preset = (await loadPreset(presetFile)).preset;
  } catch (err) {
    if (err instanceof PresetLoadError) return { problems: [...err.issues.map(formatIssue), `the preset ${presetFile} did not load`] };
    throw err;
  }

  const providers: Array<{ spec: PresetWorkspaceProvider; provider: WorkspaceProvider; address: string }> = [];
  for (const spec of presetProviders(preset)) {
    try {
      const provider = await createWorkspaceProvider({ type: spec.type, config: spec.config }, { projectDir });
      if (provider !== null) providers.push({ spec, provider, address: addressFor(preset, spec) });
    } catch (err) {
      return { problems: [`the preset's ${spec.type} workspace provider cannot be made: ${errorMessage(err)}`] };
    }
  }

  const carried: Carried[] = [];
  const modes = new Map<string, BackupWorkMode>();
  const rank: Record<BackupWorkMode, number> = { none: 0, "starts-over": 1, carried: 2 };
  for (const card of cards) {
    const n = card.number;
    const mine: Carried[] = [];
    let mode: BackupWorkMode = "none";
    const raise = (m: BackupWorkMode) => {
      if (rank[m] > rank[mode]) mode = m;
    };
    for (const { spec, provider, address } of providers) {
      const handle = provider.locate({ cardId: card.cardId, stage: address });
      if (isWithin(realDir, realPathOfMaybe(handle.path))) {
        problems.push(`${realDir} is inside the board's own folder (card ${n}'s workspace ${handle.path})`);
        continue;
      }
      let state: string;
      try {
        state = (await provider.describe(handle)).state;
      } catch (err) {
        problems.push(`card ${n}: ${errorMessage(err)}`);
        continue;
      }
      if (state === "foreign") {
        problems.push(`card ${n}'s workspace ${handle.path} was not made by this board's ${provider.kind} provider; move it away first`);
        continue;
      }
      if (state === "absent" || state === "missing") continue;
      if (!(provider instanceof GitCloneProvider)) {
        problems.push(`card ${n}'s ${provider.kind} workspace ${handle.path} cannot be carried by a backup; finish or archive card ${n} first (nexus transit archive ${n})`);
        continue;
      }
      if (provider.everyRun) {
        raise("starts-over");
        continue;
      }
      const refused = await provider.workCheck(handle);
      if (refused !== null) {
        problems.push(`card ${n}: ${refused.message}`);
        continue;
      }
      mine.push({ card, provider, handle, address, key: providerKey(spec) });
      raise("carried");
    }
    if (new Set(mine.map((c) => c.key)).size > 1) {
      problems.push(`card ${n} has clones under two git-clone providers; a backup carries one per card`);
      continue;
    }
    carried.push(...mine);
    modes.set(card.cardId, mode);
  }
  if (problems.length > 0) return { problems };
  return { cards, carried, modes };
}

/**
 * Step 9: under the content write lock, the source's head and commit count, the copy at
 * `target`, the copy's head and commit count (read from a scratch copy of it, so the
 * backup's own bytes are never opened), and `whileLocked` once they agree. A copy that
 * disagrees is a problem; `target` is left for the caller to remove.
 */
async function copyContent(
  board: BoardService,
  paths: BoardPaths,
  target: string,
  whileLocked: (source: { head: string; commits: number }) => void,
): Promise<{ head: string; commits: number } | { problem: string }> {
  const lock = await takeContentWriteLock(paths);
  try {
    const { commits } = await board.history();
    const head = commits[0]?.hash;
    if (head === undefined) return { problem: `the board at ${paths.projectDir} has no commits` };
    copyContentFile(paths, target);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-backup-check-"));
    let copy: { head: string; commits: number };
    try {
      fs.copyFileSync(target, path.join(scratch, "content.doltlite"));
      copy = readContentHead(path.join(scratch, "content.doltlite"));
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
    if (copy.head !== head || copy.commits !== commits.length) {
      return { problem: `the copy of the content is at ${copy.head.slice(0, 8)} with ${copy.commits} commits, not ${head.slice(0, 8)} with ${commits.length}; try again` };
    }
    whileLocked({ head, commits: commits.length });
    return { head, commits: commits.length };
  } finally {
    lock.release();
  }
}

/** Removes what the backup wrote: `madeDir` (the first folder it made) whole, else everything inside `dir`. */
function cleanUp(dir: string, madeDir: string | null): void {
  if (madeDir !== null) {
    fs.rmSync(madeDir, { recursive: true, force: true });
    return;
  }
  for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
}
