#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import meow from "meow";
import { Terminal, TUI, wrapStyled } from "./tui/index.js";
import { App } from "./App.js";
import { reattachPlan } from "./capsuleConversation.js";
import { resolveManifest } from "./manifest.js";
import { firstRunMurRefusal } from "./firstRunMur.js";
import {
  resolveResume,
  loadPickedSession,
  formatSessionsList,
  formatRemoteNoHistory,
  resumeOptionsFor,
  prepareRelaunch,
} from "./resumeResolution.js";
import { stopAndRelist } from "./pickerStop.js";
import { SessionPickerScreen } from "./screens/SessionPickerScreen.js";
import { FormationScreen } from "./screens/FormationScreen.js";
import { watchMember } from "./memberWatch.js";
import { formatFormationMembers, formationFlagConflict, resolveFormation } from "./formationView.js";
import type { ResumableSession } from "./sessionCatalog.js";
import type { CapsuleRecord, Formation } from "./capsuleRegistry.js";
import { MemberStatePoller } from "./memberStates.js";
import { stopFormation } from "./formationStop.js";
import { attachTarget, capsuleReachable, hasDoor, listRunningCapsulesQuietly } from "./capsuleRegistry.js";
import { DOOR_TOKEN_ENV, doorTokenTransportRefusal, resolveUrlDoorToken } from "./doorToken.js";
import { loadConfig } from "./config.js";
import { PromptHistory } from "./promptHistory.js";
import { SlashRegistry } from "./components/commandRegistry.js";
// Imported for their registration: the folder-skills and skill-artifacts providers
// join the slash registry when these modules load.
import "./folderSkills.js";
import "./skillArtifacts.js";
import { NO_TERMINAL_MESSAGE, hasTerminal, refusedFlagMessage, topLevelWord, unknownCommandMessage } from "./cliFlags.js";
import type { TopLevelWord } from "./cliFlags.js";
import { unconfinedFlagConflict, unconfinedReattachRefusal } from "./unconfined.js";
import { versionFlag } from "./versionFlag.js";
import { COMMAND_WORD as TRIGGER_WORD, HELP_LINES as TRIGGER_HELP_LINES } from "./triggers/words.js";
import { TRANSIT_HELP_LINES } from "./transitHelp.js";
import { exitAfterOutput } from "./exitAfterOutput.js";
import { runTriggerCli } from "./triggers/cli.js";

const version = versionFlag(process.argv.slice(2));
if (version !== null) {
  process.stdout.write(version.out);
  process.exit(version.exit);
}

// The words that name a command of their own, keyed on TOP_LEVEL_WORDS so a word added
// there needs a handler here, and a handler here needs its word there.
const topLevelCommands: { readonly [W in TopLevelWord]: (argv: string[]) => Promise<number> } = {
  transit: async (argv) => {
    const { runTransitCli } = await import("./transit/cli.js");
    return runTransitCli(argv, { cwd: process.cwd(), stdout: process.stdout, stderr: process.stderr });
  },
  slash: async (argv) => {
    const { runSlashCli } = await import("./slashCli.js");
    return runSlashCli(argv, {
      cwd: process.cwd(),
      home: os.homedir(),
      env: process.env,
      config: loadConfig(),
      stdout: process.stdout,
      stderr: process.stderr,
    });
  },
  skills: async (argv) => {
    const { runSkillsCli } = await import("./skillsCli.js");
    return runSkillsCli(argv, {
      cwd: process.cwd(),
      env: process.env,
      stdout: process.stdout,
      stderr: process.stderr,
    });
  },
  attach: async (argv) => {
    const { runAttachCli } = await import("./attachCli.js");
    return runAttachCli(argv, { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env });
  },
  [TRIGGER_WORD]: (argv) => runTriggerCli(argv, {
    cwd: process.cwd(),
    stdout: process.stdout,
    stderr: process.stderr,
  }),
};

const commandWord = topLevelWord(process.argv[2]);
if (commandWord !== null) {
  await exitAfterOutput(await topLevelCommands[commandWord](process.argv.slice(3)));
}

const refusal = refusedFlagMessage(process.argv.slice(2));
if (refusal) {
  console.error(refusal);
  process.exit(2);
}

const cli = meow(
  `
  Usage
    $ nexus [options]
    $ nexus slash ls [--json]   List what / reaches here, and where each entry comes from
    $ nexus skills add <scope>/<name>[@<version>]   Install a skill artifact and declare it in murmur.yaml
    $ nexus skills rm <name>    Remove a skill artifact's declaration from murmur.yaml
    $ nexus attach              List the capsules running on this machine
    $ nexus attach <session>    Open a window on one: @1, a ses_ id, or its last 4 or more characters
${TRANSIT_HELP_LINES}
${TRIGGER_HELP_LINES}

  Options
    --manifest, -m   Path to murmur.yaml
    --url, -u        Connect to an already-running remote capsule
    --workdir, -w    Working directory (default: cwd)
    --sealed         Local launch only: no network, no exec
    --unconfined     Local launch only: run the capsule as you — your home folder,
                     environment, the host filesystem and network, and sudo. No containment;
                     adds murmur/hook-command-guard to the manifest when it has none
    --continue, -c   Relaunch under this project's most recent session
    --resume [<id>]  Relaunch under a session. With no id, pick one from a list
    --formation <id> Show a running team (formation) and its members
    --version        Print the version; with --json, one JSON object that also names the commit and the murmur-sdk-ts it was built with
    --help           Print help

  Environment
    MURMUR_DOOR_TOKEN  The door token --url presents to a capsule that requires one,
                       for example MURMUR_DOOR_TOKEN=$(mur token) nexus --url <address>
                       It is sent only over https, or over http to a loopback address
                       (localhost, 127.0.0.0/8, [::1]); otherwise nexus refuses before
                       connecting.
`,
  {
    importMeta: import.meta,
    // The help starts at Usage; without this meow puts package.json's description above it.
    description: false,
    flags: {
      manifest:  { type: "string", shortFlag: "m" },
      url:       { type: "string", shortFlag: "u" },
      workdir:   { type: "string", shortFlag: "w" },
      sealed:    { type: "boolean", default: false },
      unconfined: { type: "boolean", default: false },
      continue:  { type: "boolean", shortFlag: "c", default: false },
      resume:    { type: "string" },
      formation: { type: "string" },
    },
  },
);

// The words above are the only ones nexus takes before its options: any other is a typo
// or a command this nexus does not have, never a reason to open the window.
if (cli.input.length > 0) {
  process.stderr.write(`${unknownCommandMessage(String(cli.input[0]))}\n${cli.help}\n`);
  process.exit(2);
}

// `--unconfined` applies only to a capsule launched here, so it is refused with a way in
// that launches none, and with the containment `--sealed` asks for, before anything starts.
const unconfinedConflict = unconfinedFlagConflict({
  unconfined: cli.flags.unconfined,
  url: cli.flags.url,
  formation: cli.flags.formation,
  sealed: cli.flags.sealed,
});
if (unconfinedConflict) {
  console.error(unconfinedConflict);
  process.exit(1);
}

const workdir = cli.flags.workdir ?? process.cwd();
// What Up brings back, for every window this process opens: a prompt sent in one member
// window is there in the next, and a steered message is saved under this folder, never
// under the member's.
const promptHistory = new PromptHistory(workdir);

// `--formation <id>` only shows a running team: it resolves the id, shows the team and
// exits, and never reaches the manifest, the wizard or a launch below.
if (cli.flags.formation !== undefined) {
  const conflict = formationFlagConflict(cli.flags);
  if (conflict) {
    console.error(conflict);
    process.exit(1);
  }
  const resolved = await resolveFormation(cli.flags.formation);
  if (resolved.kind === "error") {
    console.error(resolved.message);
    process.exit(1);
  }
  if (!hasTerminal(process.stdin, process.stdout)) {
    for (const line of formatFormationMembers(resolved.formation)) console.log(line);
    process.exit(0);
  }
  // One scan of the host's skill folders for every member window opened from here.
  const formationSlash = new SlashRegistry({ cwd: workdir, home: os.homedir(), env: process.env, config: loadConfig() });
  const formationTui = new TUI(new Terminal());
  formationTui.start();
  await new Promise<void>((resolve) => {
    const leave = () => {
      formationTui.stop();
      resolve();
    };
    const screen: FormationScreen = new FormationScreen(formationTui, {
      formation: resolved.formation,
      backLabel: "quit",
      onBack: leave,
      onQuit: leave,
      states: new MemberStatePoller(resolved.formation),
      onStop: (f) => stopFormation(f.formationId),
      onWatch: (member, nextMember, start) =>
        watchMember(formationTui, screen, resolved.formation, member, {
          config: loadConfig(),
          slashRegistry: formationSlash,
          promptHistory,
          nextMember,
          askSteer: start?.askSteer,
        }),
    });
    formationTui.addInputListener((event) => screen.handleKey(event));
    formationTui.addChild(screen);
    formationTui.requestRender();
  });
  process.exit(0);
}

// resolveResume must run to completion — including its error cases — before
// Terminal/TUI/App are constructed, so a bad --resume <id> or a --url+resume
// combination never flashes a TUI screen before failing.
//
// A `--url` door that requires a token gets MURMUR_DOOR_TOKEN, or else the token of
// a capsule `mur` lists at that address. `mur` is asked only when the variable is
// unset, and quietly: a `mur` that is missing or cannot list means no token, never a
// failed `--url`.
const urlDoorToken = !cli.flags.url
  ? undefined
  : process.env[DOOR_TOKEN_ENV]
    ? resolveUrlDoorToken(cli.flags.url, process.env, [])
    : resolveUrlDoorToken(cli.flags.url, process.env, await listRunningCapsulesQuietly());

// The token crosses only https, or plain http to this machine's loopback; anything else
// is refused here, before resolveResume's probe is the first connection to the door.
const transportRefusal = urlDoorToken && doorTokenTransportRefusal(cli.flags.url!, urlDoorToken);
if (transportRefusal) {
  console.error(transportRefusal);
  process.exit(1);
}

const resumeOutcome = await resolveResume({
  continueFlag: cli.flags.continue,
  resumeId: cli.flags.resume,
  url: cli.flags.url,
  workdir,
  urlDoorToken,
});

if (resumeOutcome.kind === "error") {
  console.error(resumeOutcome.message);
  process.exit(1);
}

// `--resume` with no id. The picker needs a terminal to draw in and someone to
// press a key, so a piped or scripted run gets the same list as plain lines and
// the id to pass back — it is not a failure to have nobody to ask.
let pickedSessions: readonly ResumableSession[] | undefined;
let unrecordedCapsules: readonly CapsuleRecord[] = [];
let runningFormations: readonly Formation[] = [];
if (resumeOutcome.kind === "pick") {
  if (!hasTerminal(process.stdin, process.stdout)) {
    const empty = { workdir, unrecorded: resumeOutcome.unrecorded, formations: resumeOutcome.formations };
    for (const line of formatSessionsList(resumeOutcome.sessions, new Date(), empty)) console.log(line);
    process.exit(0);
  }
  pickedSessions = resumeOutcome.sessions;
  unrecordedCapsules = resumeOutcome.unrecorded;
  runningFormations = resumeOutcome.formations;
}

// A remote connect has no use for a local manifest — resolution (and any
// wizard/seeding it might trigger) only runs for a local launch.
let manifestPath: string | undefined = cli.flags.manifest;
let runWizard = false;

if (!cli.flags.url) {
  const resolution = resolveManifest(cli.flags.manifest, process.cwd());
  if (resolution.kind === "missing") {
    const refusal = firstRunMurRefusal();
    if (refusal) {
      for (const line of refusal) console.error(line);
      process.exit(1);
    }
    // The wizard needs a TUI to render into — defer resolution to App/WizardScreen.
    // Without a terminal the refusal below stops the run first, so nothing is written.
    manifestPath = undefined;
    runWizard = true;
  } else {
    manifestPath = resolution.path;
  }
}

// Everything past here draws the window or the wizard and reads keys: with no terminal
// on stdin or stdout, nexus says so and starts nothing. The ways in that need no
// terminal (--formation, the --resume list, the first-run mur refusal) answered above.
if (!hasTerminal(process.stdin, process.stdout)) {
  process.stderr.write(`${NO_TERMINAL_MESSAGE}\n${cli.help}\n`);
  process.exit(2);
}

// What `/` reaches: scanned once here, on the host, since the capsule cannot
// see the person's own skill folders. The window's own registry knows the
// manifest its capsule launches from (the wizard's, before it is written), so `/`
// reaches the skill artifacts it declares; a --url capsule was launched from none.
const config = loadConfig();
const slashRegistry = new SlashRegistry({
  cwd: workdir,
  home: os.homedir(),
  env: process.env,
  config,
  manifestPath: cli.flags.url ? undefined : path.resolve(manifestPath ?? path.join(process.cwd(), "murmur.yaml")),
});
// A watched member was not launched from this manifest: its windows get a registry
// without one, built when the picker first opens one.
let watchSlash: SlashRegistry | undefined;

const terminal = new Terminal();
const tui = new TUI(terminal);
// Started before the picker rather than after the App is built: Terminal.start()
// registers this process's input handlers, and doing that twice would deliver every
// keystroke twice. One start, two screens in turn.
tui.start();

/** Puts the list on screen and resolves with what was chosen, or exits on Esc. */
function pickSession(sessions: readonly ResumableSession[]): Promise<ResumableSession> {
  return new Promise((resolve) => {
    const screen: SessionPickerScreen = new SessionPickerScreen(tui, {
      sessions,
      workdir,
      unrecorded: unrecordedCapsules,
      formations: runningFormations,
      memberStates: (f) => new MemberStatePoller(f),
      onStopFormation: (f) => stopFormation(f.formationId),
      onWatch: (formation, member, nextMember, start) => {
        watchSlash ??= new SlashRegistry({ cwd: workdir, home: os.homedir(), env: process.env, config });
        return watchMember(tui, screen, formation, member, { config: loadConfig(), slashRegistry: watchSlash, promptHistory, nextMember, askSteer: start?.askSteer });
      },
      onStop: (session) => stopAndRelist(workdir, session, tui),
      onPick: (session) => {
        tui.removeChild(screen);
        screen.destroy();
        resolve(session);
      },
      onCancel: () => {
        tui.stop();
        process.exit(1);
      },
    });
    tui.addChild(screen);
    tui.requestRender();
  });
}

// Resolved after the picker, so a session chosen from the list reaches the App the
// same way `--resume <id>` and `--continue` do.
const picked = pickedSessions ? await pickSession(pickedSessions) : undefined;
const resume = picked ? await loadPickedSession(picked) : resumeOutcome;
if (resume.kind === "error") {
  // Past tui.start(), so the alt screen owns the display: leave it before writing,
  // or the message is painted over and then wiped by the restore.
  tui.stop();
  console.error(resume.message);
  process.exit(1);
}

// A row the picker marked as running is reattached to rather than relaunched — but
// only once this asks the capsule itself. A pid says a process exists, not that it is
// the capsule or that it can still answer; a wedged or recycled one would otherwise
// swallow the session behind a connect that never completes.
// The record itself goes to `capsuleReachable`, and `attachTarget` carries its door
// token on, so a capsule whose door requires one is asked with it.
// A running capsule with no door is never dialled: it relaunches, as one that does not answer.
const running = resume.kind === "resume" ? resume.session.running : undefined;
const attach = running && hasDoor(running) && (await capsuleReachable(running)) ? attachTarget(running) : undefined;

// A reattach launches nothing, so it cannot honour `--unconfined`.
if (cli.flags.unconfined && attach) {
  tui.stop();
  console.error(unconfinedReattachRefusal(attach.sessionId));
  process.exit(1);
}

// An ended conversation relaunches in the project folder. One a plain `mur run` filed
// under another root has its harness transcript linked in first, or is refused here,
// before the chat opens. A reattach and a --url window launch nothing.
const relaunch = resume.kind === "resume" && attach === undefined && !cli.flags.url
  ? prepareRelaunch(workdir, resume.session)
  : undefined;
if (relaunch?.kind === "refused") {
  tui.stop();
  console.error(relaunch.message);
  process.exit(1);
}

// A reattach by --resume or --continue opens the capsule's most recent conversation and
// shows other clients' work; with no plan it goes on the session as the catalog names it.
const join =
  attach && !cli.flags.url && resume.kind === "resume" && running && hasDoor(running)
    ? await reattachPlan(running, resume.session, { workdir, named: cli.flags.resume })
    : undefined;

// A capsule this window's session hands work to was not launched from this manifest either.
watchSlash ??= new SlashRegistry({ cwd: workdir, home: os.homedir(), env: process.env, config });
const app = new App(tui, {
  config,
  slashRegistry,
  promptHistory,
  watchSlashRegistry: watchSlash,
  manifestPath,
  url:          cli.flags.url,
  urlDoorToken,
  attach,
  workdir,
  sealed:       cli.flags.sealed,
  unconfined:   cli.flags.unconfined,
  join,
  resume:       join?.resume ?? (resume.kind === "resume" ? resumeOptionsFor(resume) : undefined),
  remoteHistoryWarning: resume.kind === "remoteNoHistory" ? formatRemoteNoHistory(resume) : undefined,
  runWizard,
});

tui.addChild(app.root);
tui.requestRender();

if (relaunch?.kind === "ready" && relaunch.notice) {
  tui.commit(wrapStyled(relaunch.notice, tui.width, "\x1b[2m"));
}
