import type { BoardService } from "../board/index.js";
import { DEFAULT_COMMIT_IDENTITY, resolveCommitIdentity } from "../commitIdentity.js";
import { type Preset, providerAt } from "../preset/index.js";
import type { createWorkspaceProvider } from "../workspace/index.js";
import { runnableAt } from "./canary.js";
import type { ProveCard } from "./standins.js";

// A steer's commit: the paths a `[[canary.steer]]`'s `files` and `patch` name, less
// any the workspace's git ignore rules match (a `write` copy is never committed),
// committed on the card's
// branch through the git-clone provider's own `commitFiles`, so the commit gets the
// board's commit identity and the provider's branch and trust checks, exactly as a
// real run's committed deliverables do. The message is the steer's own; nothing in
// the commit says it was steered. The board records it in a `steer-committed` event.

/** The board event a steer's commit (or its finding nothing new) writes. */
const STEER_COMMITTED_EVENT = "steer-committed";

/** The most paths a `steer-committed` event lists. */
const STEER_COMMITTED_MAX_PATHS = 20;

/** A path a committing steer wrote and did not commit, and why. */
export interface LeftOut {
  path: string;
  /** `git-ignored` wins over `write` for a path that is both. */
  reason: "git-ignored" | "write";
}

/** Why a steer's commit was refused; the message is the reason. */
export class SteerCommitRefused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "SteerCommitRefused";
  }
}

interface SteerCommitRequest {
  card: ProveCard;
  /** The steered address, `Stage` or `Stage.track`. */
  address: string;
  /** The launch's workspace; null when it has none (a mur roster). */
  workdir: string | null;
  /** Placeholders already filled. */
  message: string;
  /** Workspace-relative, `/`-separated, placeholders filled: the `files` and `patch` paths, less git-ignored ones. */
  paths: string[];
  /** What the steer wrote and does not commit; listed on the `steer-committed` event. Absent: none. */
  leftOut?: LeftOut[];
}

type SteerCommitResult = { outcome: "committed"; commit: string; paths: string[] } | { outcome: "unchanged" };

/** Commits a steer's files, or throws `SteerCommitRefused`. */
export type SteerCommitter = (req: SteerCommitRequest) => Promise<SteerCommitResult>;

interface SteerCommitterOptions {
  preset: Preset;
  projectDir: string;
  /** The proving run's workspace factory (scratchWorkspaceFactory). */
  factory: typeof createWorkspaceProvider;
  board: BoardService;
  /** The `actor` of each `steer-committed` event: the proving run's daemon id. */
  actor: string;
}

export function makeSteerCommitter(opts: SteerCommitterOptions): SteerCommitter {
  const { preset, projectDir, factory, board, actor } = opts;
  return async (req) => {
    const { card, address, workdir, message, paths, leftOut = [] } = req;
    if (workdir === null) throw new SteerCommitRefused(`"${address}" runs without a workspace`);
    const at = runnableAt(preset, address);
    if ("problem" in at) throw new SteerCommitRefused(at.problem);
    const spec = providerAt(at.stage, at.track?.name ?? null);
    if (spec.type !== "git-clone") throw new SteerCommitRefused(`"${address}" works in a ${spec.type} workspace, not a git clone`);
    // The engine's own call, so the commit conforms and its after-run rewrite changes nothing.
    const commitIdentity = await resolveCommitIdentity(preset.commitIdentity ?? DEFAULT_COMMIT_IDENTITY, projectDir);
    const provider = await factory({ type: spec.type, config: spec.config }, { projectDir, commitIdentity });
    if (provider === null) throw new SteerCommitRefused(`"${address}" has no ${spec.type} workspace provider`);
    const result = await provider.commitFiles(provider.locate({ cardId: card.cardId, stage: address }), paths, message);
    if (result === null) throw new SteerCommitRefused(`"${address}"'s ${spec.type} workspace does not commit`);
    if (result.outcome === "refused") throw new SteerCommitRefused(result.reason);
    const listed = (result.outcome === "committed" ? [...result.paths] : [...new Set(paths)]).sort();
    const left = [...new Set(leftOut.map((l) => l.path))].sort();
    await board.write((tx) => {
      if (tx.getCard(card.cardId) === null) return;
      tx.appendEvent({
        cardId: card.cardId,
        kind: STEER_COMMITTED_EVENT,
        payload: {
          stage: address,
          canary: card.name,
          outcome: result.outcome,
          commit: result.outcome === "committed" ? result.commit : null,
          paths: listed.slice(0, STEER_COMMITTED_MAX_PATHS),
          pathCount: listed.length,
          leftOut: left.slice(0, STEER_COMMITTED_MAX_PATHS),
          leftOutCount: left.length,
          subject: message.split(/\r?\n/)[0],
          actor,
        },
        needsHuman: false,
      });
    });
    return result;
  };
}
