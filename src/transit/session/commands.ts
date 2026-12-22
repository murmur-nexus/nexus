import type { BoardService, Card } from "../board/index.js";
import type { TransitCliIo } from "../command.js";
import type { Preset } from "../preset/index.js";
import type { WatchOutcome } from "../../watchMode.js";
import { resolveCardAttach } from "./attach.js";
import { cardRuns } from "./cardRun.js";
import { checkCardResume } from "./resume.js";
import { line } from "../../util.js";

// The bodies of `nexus transit attach|resume`, past flag parsing and the board lookup
// in cli.ts (`show`, which prints a card's run with `formatCardRun`, is in
// ../intervene/commands.ts). Attach and resume are two mechanisms (spec §9.2): attach opens
// Track A's watch view on the card's live capsule; resume says why a stopped run is not
// reopened (ADR 0022). Attach resolves before any screen is drawn, so a refusal never
// flashes one, and loads the terminal UI only once it has something to show.

interface CardCommandArgs {
  /** Open on the project's board; closed here once the card's runs are read. */
  board: BoardService;
  card: Card;
  /** The `<card>` argument as typed. */
  ref: string;
  projectDir: string;
}

interface AttachArgs extends CardCommandArgs {
  member?: string;
  track?: string;
}

interface ResumeArgs extends CardCommandArgs {
  preset: Preset;
  track?: string;
}

function interactive(io: TransitCliIo): boolean {
  return io.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
}

/** `nexus transit attach`: watch the card's live capsule, or a member of its team, until Ctrl+C. */
export async function runAttach(io: TransitCliIo, args: AttachArgs): Promise<number> {
  const { board, card } = args;
  const n = card.number;
  const runs = await cardRuns(board, card);
  await board.close();
  const resolved = await resolveCardAttach({
    card,
    runs,
    ...(args.member === undefined ? {} : { member: args.member }),
    ...(args.track === undefined ? {} : { track: args.track }),
  });
  if (resolved.kind === "refused") {
    line(io.stderr, resolved.line);
    return 1;
  }
  if (!interactive(io)) {
    line(io.stderr, `nexus transit attach needs a terminal to show card ${n}'s run; nexus transit show ${n} prints it`);
    return 1;
  }

  const [
    { Terminal, TUI }, { App }, { watchMember }, { loadConfig }, { attachTarget }, { memberLabel, nextWatchableMember },
    { PromptHistory },
  ] =
    await Promise.all([
      import("../../tui/index.js"),
      import("../../App.js"),
      import("../../memberWatch.js"),
      import("../../config.js"),
      import("../../capsuleRegistry.js"),
      import("../../formationView.js"),
      import("../../promptHistory.js"),
    ]);
  const { target } = resolved;
  // A steered message is saved under the project, never under the member's folder.
  const promptHistory = new PromptHistory(args.projectDir);
  const tui = new TUI(new Terminal());
  tui.start();
  let outcome: WatchOutcome;
  let watched: string;
  if (target.kind === "member") {
    const { formation } = target;
    outcome = await watchMember(tui, null, formation, target.member, {
      config: loadConfig(),
      promptHistory,
      exit: "leave",
      nextMember: (after) => nextWatchableMember(formation, after, () => undefined),
    });
    watched = memberLabel(outcome.kind !== "switch" && outcome.member !== undefined ? outcome.member : target.member);
  } else {
    // The same watch-only App `watchMember` opens, on a capsule that is no team's member.
    outcome = await new Promise<WatchOutcome>((resolve) => {
      const app = new App(tui, {
        config: loadConfig(),
        promptHistory,
        watch: {
          // The record itself goes in, never a copy: its door token is non-enumerable.
          target: attachTarget(target.record),
          member: target.label,
          formationId: null,
          workdir: target.record.workdir,
          exit: "leave",
          onDetach: resolve,
        },
      });
      tui.addChild(app.root);
      tui.requestRender();
    });
    watched = "capsule";
  }
  tui.stop();

  switch (outcome.kind) {
    case "failed":
      line(io.stderr, `nexus transit attach: ${outcome.reason}`);
      return 1;
    case "ended":
      line(io.stdout, `card ${n}'s ${watched} ended: ${outcome.reason.replace(/\.$/, "")}.`);
      return 0;
    default:
      line(io.stdout, `Left card ${n}; its run carries on.`);
      return 0;
  }
}

/**
 * `nexus transit resume`: why the card's stopped run is not reopened. Every model stage runs as a
 * team (ADR 0022), and mur run --roster takes no --resume, so this always refuses, saying what does.
 */
export async function runResume(io: TransitCliIo, args: ResumeArgs): Promise<number> {
  let card: Card;
  let runs: Awaited<ReturnType<typeof cardRuns>>;
  let boardId: string;
  try {
    boardId = (await args.board.info()).boardId;
    card = await args.board.getCard(args.card.cardId);
    runs = await cardRuns(args.board, card);
  } finally {
    await args.board.close();
  }
  const refusal = checkCardResume({
    preset: args.preset,
    boardId,
    card,
    runs,
    projectDir: args.projectDir,
    ...(args.track === undefined ? {} : { track: args.track }),
  });
  line(io.stderr, refusal.line);
  return 1;
}
