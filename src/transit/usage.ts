// What `nexus transit` accepts: its usage text and its command names.

import { DEFAULT_ARTIFACTS } from "../artifactNames.js";
import { DEFAULT_INTERVAL_SECS } from "./run/index.js";

export const TRANSIT_USAGE = `
  Usage
    $ nexus transit import [<path>...] [--project <dir>] [--preset <file>] [--watch] [--reason <text>]
    $ nexus transit add "<title>" [--field <name>=<value>]... [--epic <text>] [--stage <name>] [--depends-on <card>]... [--json] [--project <dir>] [--preset <file>] [--reason <text>]
    $ nexus transit edit <card> [--title <text>] [--epic <text>] [--field <name>=<value>]... [--unset <name>]... [--project <dir>] [--preset <file>] [--reason <text>]
    $ nexus transit dep add|rm <card> --on <card> [--project <dir>] [--reason <text>]
    $ nexus transit touches <card> (<path>... | --file <path> | --clear) [--project <dir>] [--preset <file>] [--reason <text>]
    $ nexus transit tick   [--project <dir>] [--preset <file>] [--max-capsules auto|<n>] [--reason <text>]
    $ nexus transit run    [--project <dir>] [--preset <file>] [--max-capsules auto|<n>] [--interval <secs>] [--reason <text>]
    $ nexus transit daemon [--project <dir>] [--preset <file>] [--max-capsules auto|<n>] [--interval <secs>]
    $ nexus transit status [--project <dir>] [--preset <file>] [--json]
    $ nexus transit needs  [--project <dir>] [--preset <file>] [--json]
    $ nexus transit capacity [--project <dir>] [--preset <file>] [--json]
    $ nexus transit doctor [--project <dir>] [--preset <file>] [--json]
    $ nexus transit attach <card> [--project <dir>] [--member <name>] [--track <name>]
    $ nexus transit resume <card> [--project <dir>] [--preset <file>] [--track <name>]
    $ nexus transit ls           [--stage <name>] [--all] [--project <dir>] [--preset <file>] [--json]
    $ nexus transit show         <card> [--at <commit>] [--project <dir>] [--preset <file>] [--json]
    $ nexus transit why          <card> [--project <dir>] [--preset <file>] [--json]
    $ nexus transit deliverables <card> [--kind <kind>] [--all] [--show <kind> [--at <n>]] [--project <dir>] [--preset <file>] [--json]
    $ nexus transit logs         <card> [-f] [--limit <n>] [--json | --output] [--project <dir>]
    $ nexus transit cost         [<card>] [--by <stage,track,model>] [--json] [--project <dir>] [--preset <file>]
    $ nexus transit history      [<card>] [--limit <n>] [--project <dir>] [--json]
    $ nexus transit log          [-f] [--card <card>] [--actor <text>] [--limit <n>] [--at <commit>] [--json] [--project <dir>]
    $ nexus transit log add      "<what was done>" [--card <card>] [--project <dir>] [--reason <text>]
    $ nexus transit shell        <card> [--project <dir>] [--preset <file>]
    $ nexus transit retry|rerun|delete <card> [--yes] [--project <dir>] [--preset <file>] [--reason <text>]
    $ nexus transit retry|rerun <card> --from-main [--yes] [--project <dir>] [--preset <file>] [--reason <text>]
    $ nexus transit retry <card> --dry-run [--project <dir>] [--preset <file>]
    $ nexus transit stop         <card> [--yes] [--project <dir>] [--reason <text>]
    $ nexus transit archive      <card> [--yes] [--project <dir>] [--preset <file>] [--reason <text>]
    $ nexus transit park         <card> [--project <dir>] [--reason <text>]
    $ nexus transit resolve      <card> [--note <text>] [--project <dir>] [--reason <text>]
    $ nexus transit mv           <card> <stage>[.<track>] [--yes] [--dry-run] [--project <dir>] [--preset <file>] [--reason <text>]
    $ nexus transit restart      <card> <stage>[.<track>] [--yes] [--project <dir>] [--preset <file>] [--reason <text>]
    $ nexus transit event        <name> --card <card> [--note <text>] [--project <dir>] [--preset <file>] [--reason <text>]
    $ nexus transit subscribe    <door> --name <name> [--operator] [--events <kind>,...] [--project <dir>]
    $ nexus transit unsubscribe  <name> [--project <dir>]
    $ nexus transit subscribers  [--json] [--project <dir>]
    $ nexus transit serve        --port <n> [--project <dir>] [--preset <file>] [--key-file <path>]
    $ nexus transit operator init [--name <n>] [--project <dir>] [--preset <file>] [--model <choice>] [--tool-port <n>]
    $ nexus transit preset install <source> [--project <dir>] [--set <name>=<value>]... [--credential <name>=<VARIABLE>]... [--yes] [--no-install]
    $ nexus transit preset verify [--project <dir>] [--package <source> [--set <name>=<value>]...] [--json]
    $ nexus transit preset needs <source> [--set <name>=<value>]... --json
    $ nexus transit preset needs <source> (--project <dir> | --repo <git url | absolute path>) [--set <name>=<value>]... --json
    $ nexus transit preset pack <source> [--out <dir>]
    $ nexus transit prove        <preset> [--set <name>=<value>]... [--live] [--repeat <n>] [--deadline <secs>] [--out <dir>] [--keep] [--json]
    $ nexus transit target provision <target> --board <id> --preset <name>[@<version>]|<scope>/<name>@<version> [--set <name>=<value>]... [--operator] [--max-cards <n>|none] [--max-tokens <n>|none] [--repo <git url | absolute path>]
    $ nexus transit target set       <target> --board <id> --set <name>=<value>... [--reason <text>]
    $ nexus transit target mv        <target> <card> <stage>[.<track>] --board <id> [--yes] [--dry-run] [--reason <text>]
    $ nexus transit target retry     <target> <card> --board <id> [--yes] [--from-main | --dry-run] [--reason <text>]
    $ nexus transit target status    <target> --board <id>
    $ nexus transit target teardown  <target> --board <id>
    $ nexus transit board backup  <dir> [--move] [--project <dir>] [--reason <text>]
    $ nexus transit board restore <dir> [--project <dir>] [--reason <text>]

    import   Read card files into the board (default: <project>/.nexus/transit/cards).
             --watch keeps watching that folder after the first import. When there is a preset,
             each file's fields are checked against its card_fields.
    add      Create a card in --stage (default: the preset's first stage; Backlog when there is no preset) with a new crd_ id, as a card file holding the same
             values would: the same checks, the same refusals. --field <name>=<value> sets a field, typed as the
             preset's card_fields declare it; --depends-on <card> adds a dependency. --json prints the card as one
             JSON object, and a refusal as {"error":{"code","message"}}.
    edit     Change the card's title, epic or fields; --unset <name> removes a field. Fields are checked
             against the preset's card_fields. A running card's run keeps what it was briefed with; its
             next stage reads the new values. Refused for a card with a card file: change the file instead.
    dep      Add or remove the dependency of <card> on --on <card>. An edge that would close a cycle is
             refused, and so is a card with a card file.
    touches  Replace the repository paths the card declares it will change: each a path from the
             repository root that covers itself and everything beneath it (src covers src/cli.rs);
             globs are refused. --file reads one path per line (# comments, blank lines skipped);
             --clear removes the declaration. Under the preset's touch_lock, a card may not enter or
             be dispatched in the lock's span while an unfinished card there declares an overlapping
             path. Not card-file state: allowed for a card with a card file, and an import keeps it.
    tick     One pass over the board, then wait for the runs it started and route their results.
    run      Pass over the board until it is quiet: nothing in flight and nothing left to do.
    daemon   Pass over the board until stopped, reloading the preset when its file changes (Ctrl-C waits for runs in flight; twice leaves them running).
             It runs the preset's notify command when a card starts needing a person.
    status   First the needs list, as nexus transit needs prints it; then the items with the operators;
             then the cards waiting on dependencies, on locks (the preset's touch_lock; complete cards
             waiting to enter a stage too) and on capacity, each with its wait; then the cards sent
             back by a script (a script stage that exits 99 with on_outcome.rejected.return_to), each
             with the stage that refused it and its note; then the cards in each merge queue, each
             with its position and what it waits for; then each running
             card, how long it has run, and the last progress its capsule reported. A driver's
             --max-capsules number is its own and is not visible here.
    needs    Everything that waits on a person, oldest first, each with a kind (stalled,
             needs-person, confirm, manual, protected, unready), one line saying why it waits, and the exact
             nexus transit commands that move it on, one per line, each followed by a line saying what it
             keeps and what it drops; nothing needs you when nothing does.
             Stalled cards, open needs-a-person items, cards awaiting a
             confirming event, cards at a stage that moves on by hand, and cards a capsule created in a
             first stage that runs nothing. protected: a move on enters, leaves or passes a stage an
             operator's grant protects, so only a person makes it. unready: stages whose capsule cannot start, one
             item per cause, with mur's Fix: lines and the cards each stage holds, from what the drivers
             recorded on the board. Writes nothing and runs no mur.
             --json prints {"needs":[...],"notComputed"}; each need carries those lines as effects, one
             per command. An unready need has card null and one more key, unready: what stops the stages,
             the fixes, and each stage with its cards.
    capacity What the host can carry and what Transit holds of it: the host's memory and vCPUs, each
             running capsule run on this machine (what it holds and may still use), each stage's learned
             profile (measured from its runs' cgroups, or its capsule's caps until 3 runs are measured),
             the peak memory and cores of its measured runs with a suggested memory and CPU limit and the
             --set that applies each, from 1 measured run on, and every card waiting on capacity.
             limits reached is what mur recorded each stage's runs reached of their limits: the average
             and largest peak, the limit they had and a suggested one. --json prints that section
             alone as one document, by stage.
             Reads only. A driver's --max-capsules number is its own and is not visible here.
    doctor   Whether each capsule the preset binds can start on this host: mur doctor --json once per
             capsule, from the folder it runs from, and its verdict for every stage and track that runs it
             (ready, refused with each error's code, message and Fix:, or unchecked and why), with the
             warnings. Exit 0 only when all are ready. --json prints one document. Never opens the board.
    attach   Watch the card's live capsule (a team's lead, or --member); s then y steers, Ctrl+C leaves it running.
    resume   Continue the card's stopped session, its conversation replayed, as nexus --resume does.
    ls       One line per card, in preset order: number, stage, status, running, held, needs a person.
             --stage keeps one stage; --all includes archived cards.
    show     Everything about one card: its run at its stage (for a team, each member's status, the
             lead marked), fields, dependencies, deliverables, notes, last report (the capsule's own
             summary) and recent events. --at <commit> shows the card as that commit held it, read only:
             running, workspace and admission are not kept in history. A resolved card that is still
             stalled gets a line naming the commands that move it on.
    why      The one reason that holds the card: finished or archived, needs a person, in a merge queue
             (its position and what it waits for), running, a capsule
             mur doctor does not call ready on a host (its address, capsule, host, first error and Fix:,
             from what the board recorded), waiting on a person, an admission wait; else that nothing
             does. Runs no mur and writes nothing. --json prints { card, reason }.
    deliverables  The card's current deliverables by the stage that produced them, with local paths,
                  each numbered within its kind (v1, v2, …) with the sha256, size and commit recorded
                  when it was attached, and whether the file now holds other content. --all lists
                  every version, those a return superseded or a later run replaced marked.
                  --show <kind> prints the newest current one exactly as recorded, --at <n> version n:
                  from git when a commit still holds it, else from the file when it is unchanged.
    logs     The card's event log, oldest first; -f follows it. --json prints each event whole as one JSON object per line, for scripts. --output prints the card's latest script output instead; -f follows a running one.
    cost     What runs spent per stage and track, for the card or, with no card, the whole board: runs,
             sessions, tokens (input, output, cache read, cache write) and capsule time summed from the traces
             of the sessions they started, and wall time from each run's start to its end. Script runs count
             with their wall time and zero tokens. Under each stage or track: per run (the average over the
             runs there that have ended) and last run; board-wide, under total: per card (over finished cards)
             and last card. Then a waited table: per stage, the time cards spent there while nothing ran
             (terminal stages left out). A session whose trace is gone or unreadable, and a run with no end
             recorded, is named and left out. Each row names its token basis: provider, harness, estimate,
             or mixed (its token cells left blank; - for none); input never holds cache read or cache write.
             --by groups the runs by stage, track and model (any of them, comma-separated, in the order
             given) instead of by address, a mixed group split into one part row per basis.
    history  The board's commits, newest first: one per tick that changed it and one per command write.
             With <card>, only the commits that changed it. --limit keeps the newest <n>.
    log      How the board was operated: every event it stored, from every card and the board itself, oldest
             first, each with who acted (a person's command, a named caller, or a driver process), what
             happened, the card and its address, and the reason when one was given. --card keeps one card's
             (a deleted card's too); --actor keeps those whose actor contains <text>; --limit keeps the
             newest <n>; --at <commit> reads the log as that commit held it; -f follows new entries;
             --json prints one JSON object per entry.
    log add  Record something done outside a board command (resetting a clone, installing a program), with
             --card naming the card it concerns. It moves nothing and changes no card.
    shell    A shell in the card's workspace.
    retry    Continue the card's stopped session at its stage; reruns the stage when the session is gone.
             --from-main does not continue: it reruns the stage, and starts the stage over from the current
             tip of the workspace's start point. --dry-run prints what retry would drop and keep, and
             changes nothing.
    rerun    Remove this stage's deliverables, notes and workspace changes; the next tick runs it from the start.
             --from-main starts the stage over from the current tip of the workspace's start point, which
             becomes the workspace's base; it refuses when that would drop earlier stages' work.
    stop     End the card's run and everything it started; the card is left stalled.
    park     Nothing runs the card until nexus transit retry. The next pass shelves its git-clone workspace
             (its work kept in the provider's shelf, its budget place freed); retry restores it as it was.
    resolve  End the card's needs-a-person item; the card stays where it is.
    archive  Stop the card's runs, tear down each of its workspaces through its provider, then archive it.
             A workspace with uncommitted work, or commits neither a remote nor the start point holds, is kept
             and still counts against its budget; on an archived card, archive tears down what is still on disk.
             A shelved workspace's work stays in its shelf.
    delete   Stop the card's runs, remove its workspaces, and delete it; its history stays.
    mv       Move the card to <stage>[.<track>]. A backward move reverses each stage it passes that produced output.
             --dry-run prints what the move would do, and changes nothing.
    restart  Send the card back to an earlier <stage>[.<track>] and start it over there from the current tip of
             the workspace's start point: reverse each stage it passes, discard and record the commits and
             changes that tip lacks, and leave the card idle for the next tick, all under one lock, so no run
             starts on the old base. Refused when it would drop earlier stages' work. Nexus does not close the
             card's pull request; a reverse script of the preset or a person does that.
    <card>   A crd_ id, a card number or a legacy id.
    event    Tell the board an outside event happened to --card <card>: a card awaiting <name> moves on
             at the next tick, and a name under domain_events.needs_human raises a person, with --note.
    serve    Serve the board tool for this board on 127.0.0.1:<port> (0 picks a free one) until Ctrl-C: a capsule's
             relay calls POST /v1/call with the key in --key-file (default: tool.key beside the machine file,
             made 0600 when missing). Each call is answered only for the verbs the capsule's manifest grants, is
             refused when a move would enter, leave forward or pass a protected stage, and every write is recorded
             under the capsule's name with its reason. One line per call is printed.
             See the docs, "Give a capsule the board tool".
    operator init  Write a ready operator capsule for this board into .nexus/transit/operators/<name>/ (--name,
             default operator): murmur.yaml (a standing capsule on --model's driver, default anthropic, holding the
             board tool's relay ${DEFAULT_ARTIFACTS.toolTransitBoardRelay} with the grant read, retry, rerun, park, resolve
             and log add, every stage a person gates protected), instructions.md and a README.md of the exact
             commands that serve the tool, start the capsule with mur run, subscribe it as an operator, attach to
             it and stop it. Versions are the ones mur install picks; --tool-port is the port serve will use
             (default: fixed per project, 40000-49999). Starts nothing and subscribes nothing. Run again, it
             refreshes each file it wrote and keeps one you changed, writing the fresh copy beside it as <file>.new
             (.operator-init.json records what it wrote). When an artifact will not resolve, it writes nothing.
    preset install  Install a preset package into <project>/.nexus/transit/. <source> is a folder (the package),
             a file in it, <name>[@<version>] from presets/transit/ when nexus runs from its repository, a packed
             preset <file>.mur.zip (preset pack), or <scope>/<name>@<version>, the packed preset mur install -g stored
             in ~/.murmur/artifacts/ (else in <project>/.murmur/artifacts/). A packed preset is checked whole before
             any value is filled (the .sha256 beside it, every entry, its murmur.yaml and murmur-summary.json made
             again from its files, or the summary nexus 0.7 and 0.8 wrote) and refused if it differs; it then
             installs as its folder would. The package's
             package.yaml declares its parameters; each value comes from --set <name>=<value>, the value an earlier
             install recorded, an answer (at a terminal, without --yes), default_from, then default, and is checked
             against its type. A missing or wrong value, a package error, or a preset that does not load once its
             values are filled in is refused, naming it, and nothing is written. Each {{ param.<name> }} is then filled
             in and every file placed; a file you changed is kept, the fresh copy written beside it as <file>.new
             (.preset-install.json records what was written and the values). A file or folder package.yaml lists under
             conditional_files is placed only under the parameter values it names (each one left out is printed as not
             placed), and a file an earlier install placed that the values now leave out is deleted when it is exactly
             as that install wrote it, else left on disk. Then it pins each capsule's artifacts
             (mur install; --no-install skips it), prints the readiness report as doctor does,
             and what is left to do. A newer version of the same package keeps the values already given; an older one
             or another package is refused. A type: path parameter's value belongs to this machine: the preset file
             keeps its placeholder (filled in each time Transit reads the preset), every other file holding one is
             written only here and listed in .git/info/exclude (the git section), and .preset-install.local.json keeps
             these values; .preset-install.json keeps what is the same on every machine. A clone runs the same
             install once; machine files git already tracks get a git rm --cached line under left to do. package.yaml may also declare credentials by name: each
             {{ credential.<name> }} becomes the variable this board reads (--credential <name>=<VARIABLE>, else the one
             an earlier install recorded, else the package's default), and the install says which are not set, with the
             mur config set command for each, never a value (only the credentials whose when holds, when package.yaml
             gives one); it also warns when a bound capsule's tool-report cannot
             file a deliverable kind its stage produces. Neither changes the exit code. Never opens the board, starts
             a daemon or writes a credential.
    preset verify  Say whether <project>/.nexus/transit/ still holds the files preset install placed: each file
             .preset-install.json records is same, changed (other bytes, or a symlink or blocked folder in its place)
             or missing, and every other file the board does not own itself is extra (the <file>.new fresh copies
             included). A machine file is judged against .preset-install.local.json; without that record (a fresh
             clone) it is missing or changed, and the install to run is named. With --package <source> (what preset install takes) it also renders that package with this
             board's recorded values and credential variables, then --set, then default_from, then default, never
             asking, and says of each file same, differs, missing or not in package. A script stage or track of the installed
             preset without a valid purpose (one line of at most 120 characters that says what the script does) is
             listed as refused under preset. --json prints the lists as one document. Writes nothing; never opens the
             board or starts mur. Exits 0 when everything matches, 1 when anything differs or a script has no
             purpose, 2 on a usage error, 3 when there is nothing to compare with: no record, a record that
             does not read, or a --package that does not read or render or has a script without a purpose.
    preset needs  Print what a preset package needs, as one JSON document: the capsules its stages, tracks and
             script_capsules name, what each may reach (its network hosts, its programs, and whether a member reads
             the lead), the credentials they read, the harness logins they use, the parameters that decide one
             of these and have no value (unresolved), and the parameters with no value that works everywhere, each
             with the reason (firstInstall). <source> is what preset install takes, a packed preset included. Each parameter takes its
             --set value, else its default; nothing is asked, and no recorded value, default_from or folder of this
             machine is read. Writes nothing and starts no process. With --project or --repo, the values and
             credential variables in that project's .nexus/transit/.preset-install.json come after --set and before
             the defaults, as in target provision: --project reads the folder as it is, committed or not, and starts
             no process; --repo has git read the HEAD of the repository (a git url, or an absolute or ~/ path) into a
             temporary folder, removed again, with this machine's git credentials and at most 45 s. A value or a
             record preset install would refuse is refused. Every error goes to stderr and leaves stdout empty. Exits
             0 with the document, 1 when the package, the project or the repository is refused, 2 on a usage error
             (--json is required: it is the only form).
    preset pack  Pack a preset package into one artifact, <out>/<name>-<version>.mur.zip (--out defaults to the
             current folder), which mur install stores as it is. <source> is a package folder or <name>[@<version>].
             The archive holds a murmur.yaml made from package.yaml (name, version, description, runtime: preset,
             requires as exact versions), murmur-summary.json (the stages in order with what serves each, the settings,
             credentials, rosters with one variant per value of a setting their sources name, script capsules and
             scripts with their purpose, templates unfilled and the parameters each names), package.yaml and
             every package file; the same package gives the same bytes. Refused, naming every problem and writing
             nothing, for a name that does not start with preset-, a root murmur.yaml or murmur-summary.json, any
             problem preset install finds, a capsule folder without a murmur.lock pinning each artifact its
             murmur.yaml names, a templated artifact name or version, a templated roster path, a source outside the
             package, a setting in a source path that is not a select or a boolean, a \${VAR} no credential
             declares, or a script stage or track without a purpose of one line and at most 120 characters. Exits 0 packed, 1 refused, 2 on a usage error.
    prove    Run the preset's own proving set (project/, cards/*.toml canaries, fixtures/; it is proving/ beside the
             preset file, or, for a package, <package folder>.proving/ beside its folder) on a throwaway board in a private temporary folder, and report every stage, track, outcome,
             loop, forward exit, cap and gate as exercised or not, each canary against its expectation, and what was
             done in place of a person or an outside service. <preset> is a preset file, or a folder holding
             preset.yaml, or a preset package folder, its package.yaml or its preset file. --set <name>=<value>
             gives a package's parameters the way preset install takes them, then default_from, then default;
             nothing is asked, and without --live nothing is installed. The run works from a copy of the preset's
             folder in the temporary folder that leaves out only .git and the board's own paths; .murmur/ project
             stores are copied as they are, never rendered. With --live on a package, each live judge's murmur.yaml
             capsule gets mur install (--frozen with a murmur.lock) in the run's copy before the first canary; a
             failed install is refused with the mur install -g command for each missing artifact. Steered stages
             start no capsule and need no mur; script stages run their real script; a person's steps go through mv
             and event. Neither workspace budgets nor this machine's capacity (--max-capsules, memory, CPU) hold a
             canary back. --live also runs each planted and control canary, its judge's real capsule once per copy
             (--repeat <n> copies, 1-20), and measures the judge's catch rate and false alarms. --deadline <secs>
             limits the whole run (default 1800). --out <dir> (new or empty) keeps report.md, report.json and
             evidence/; --keep leaves the temporary folder; --json prints the document. Everything else the run
             created is removed. Exit 0 when every canary that ran met its expectation.
    target   Make, steer, read and remove a board on a named target: local (this host) or one targets.yaml (beside the
             machine file) names, whose command reaches another host's nexus over SSH or the like. provision builds
             <boards_dir>/<id>/ from a preset, starts its daemon, and hands over each scope, credential or readiness
             fix a person must give; status reads it; teardown stops it and archives every card. Each prints one
             JSON document on stdout; exit 0 done (a hand-over included), 1 refused or failed, 2 usage. Caller
             values travel only as data.
             --preset names a package in the target's library, or as <scope>/<name>@<version> a packed preset that
             mur install -g stored on the target (a stored file has the scope local); it is never a path.
             --repo makes <boards_dir>/<id>/ a git clone of that project (a git url, or an absolute or ~/ path on
             the target), keeps a clone of the same project as it is, and refuses a folder holding anything else.
             When the preset names a start_command (the board's own start), provision runs it in the board folder
             and starts the daemon with the environment it built; the document names its variables (daemon.env).
             When the preset names a host_check, provision runs it in the board folder with the board's environment,
             starts no daemon until it exits 0, and the document carries its result and last lines (hostCheck).
             set installs the board's own preset again with only the named values changed, then does what a repeat
             provision does; a live daemon is never stopped, and takes the change up on its next pass. mv and retry
             run the board's own mv and retry there, as you, with their refusals; --dry-run prints the plan and
             changes nothing.
    board backup   Write the board to <dir>, a new or empty folder: its content with its whole history, its
                   log, every card's reports, transitions and deliverable records, script logs and deliverables
                   files, the process files under .nexus/transit, and the work in each card's git-clone clone
                   (commits, refs and uncommitted changes, on disk or shelved). No credential, lease, subscriber
                   or driver state goes in. Refused, writing nothing, while a card runs or a chat holds it, or when
                   a card's work cannot be carried (a git-worktree or tmpdir workspace, a stash, a merge in
                   progress, an untrusted clone config). --move then marks this copy moved out: it stays
                   readable, and every write, tick, run and daemon here is refused, naming the backup. Deleting
                   .nexus/transit/board/moved-out.json by hand undoes a --move.
    board restore  Put the board in <dir> back in a project folder that has no board, on this host or another,
                   under this HOME: the content (checked against the backup's head and commit count), the
                   missing process and script files (a file that differs from the backup's is refused), and each
                   carried clone into this host's git-clone shelf, so the card's next run rebuilds it with its
                   commits. Writes a board-restored entry in the board log, and warns when the old copy may still
                   be running (a backup without --move, or one restored before).
    subscribe    Register an operator capsule on this host, <door> its address (a URL or as mur ps prints it), as
                 subscriber --name: each board event of the kinds --events lists (default all: needs_human, waiting,
                 stalled, run_finished, done, preset_reloaded, capacity_held) is sent to it as an A2A task, at least
                 once, by every tick, run and daemon. Kept in the board's lease file, never the preset; registering
                 a name again replaces its door and kinds. --operator makes it an operator: it is also sent the
                 kind escalation: one task for each card that starts needing a person, which the person has at the
                 same time. An operator acts on it with its own commands; nothing is claimed.
    unsubscribe  Remove the subscriber and drop its pending deliveries.
    subscribers  Each subscriber: its door and kinds, who registered it, what it has been sent, what is pending,
                 and any failure streak. --json prints one JSON array.
    --yes    Do what a command lists as removed without asking; required without a terminal.
    --json   On status, needs, ls, show, deliverables, history, cost and subscribers: one JSON document on
             stdout instead of the text (not with deliverables --show). A refusal of those or of logs prints
             {"error":{"code","message"}} on stdout and nothing on stderr. The fields are listed in the
             docs (reference/cli.md, "Reading the board as JSON").
    --reason <text>  Why you did it: stored with every event the command writes, shown by nexus transit log and in history.
    --project <dir>       The project whose board to use (default: the current directory).
    --preset <file>       The preset to run cards through, or to check imported card fields against
                          (default: <project>/.nexus/transit/preset.yaml).
    --max-capsules auto|<n>
                          Capsules start only when the host can carry them, always: a run waits until the
                          memory left after a reserve and what running capsules may still use covers its
                          expected peak, and while expected cores would pass vCPUs × capacity.cpu_factor.
                          A run whose peak is not measured yet starts on a machine running no capsule;
                          memory is checked only where the host reports it available (Linux).
                          auto (the default) adds nothing to that. <n> is a count ceiling on top: at most <n>
                          capsules running at once on this machine, counting every Transit driver you run
                          here, on any board; each driver holds its own <n> against that one count. A driver
                          without it has no count ceiling, but its capsules still count against the others.
    --interval <secs>     Seconds between passes while no run ends sooner (default: ${DEFAULT_INTERVAL_SECS}).
    --member <name>       The member of the card's team to watch (default: its lead).
    --track <name>        The track to use when the card has runs on several (Stage.track or the track name).
`;

/** The line a usage error ends with, in place of the whole usage text. */
export const TRANSIT_USAGE_HINT = 'Run "nexus transit --help" for the full usage.';

/** The commands that look at, move and intervene on one card (src/transit/intervene/commands.ts). */
export const INTERVENTION_COMMANDS = [
  "ls",
  "show",
  "deliverables",
  "logs",
  "shell",
  "retry",
  "rerun",
  "stop",
  "park",
  "resolve",
  "archive",
  "delete",
  "mv",
  "restart",
  "history",
] as const;
export type InterventionCommand = (typeof INTERVENTION_COMMANDS)[number];

/** The commands that talk to the agent behind one card (src/transit/session/commands.ts). */
export const CARD_COMMANDS = ["attach", "resume"] as const;
export type CardCommand = (typeof CARD_COMMANDS)[number];

/** Every command, in the order an unknown one is answered with. */
export const COMMANDS = [
  "import",
  "add",
  "edit",
  "dep",
  "touches",
  "tick",
  "run",
  "daemon",
  "status",
  "needs",
  "capacity",
  "show",
  ...CARD_COMMANDS,
  ...INTERVENTION_COMMANDS.filter((c) => c !== "show"),
  "cost",
  "event",
  "log",
  "subscribe",
  "unsubscribe",
  "subscribers",
  "serve",
  "operator",
  "doctor",
  "why",
  "preset",
  "prove",
  "target",
  "board",
] as const;

/** Whether `nexus transit <name>` is a command of this nexus. */
export function hasTransitCommand(name: string): boolean {
  return (COMMANDS as readonly string[]).includes(name);
}
