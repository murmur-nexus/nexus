import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  FORMATION_ID_PATTERN,
  endedNote,
  formatFormationMembers,
  formatFormationsList,
  formationCounts,
  formationFlagConflict,
  formationStartedAt,
  formationSummary,
  isLead,
  LEAD_MARK,
  leadLabel,
  liveSummary,
  memberDetailLines,
  memberLabel,
  memberNames,
  resolveFormation,
  teamEndedLine,
  teamHasEnded,
} from "../src/formationView.js";
import { formatSessionsList } from "../src/resumeResolution.js";
import { ENDED_REASON, NOT_ANSWERING_REASON } from "../src/capsuleRegistry.js";
import type { CapsuleRecord, Formation, FormationMember, MachineCapsules } from "../src/capsuleRegistry.js";
import type { MemberState } from "../src/memberStates.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const NOW = new Date("2026-10-22T12:00:00Z");
const FRM = formationId("a");

function member(name: string | undefined, record: Partial<CapsuleRecord>, status: FormationMember["status"] = "running"): FormationMember {
  const r = capsuleRecord({ formationId: FRM, ...(name === undefined ? {} : { formationMember: name }), ...record });
  return status === "running"
    ? { name, status, record: r }
    : { name, status, reason: NOT_ANSWERING_REASON, record: r };
}

function machine(formations: Formation[], standalone: CapsuleRecord[] = []): MachineCapsules {
  const capsules = new Map<string, CapsuleRecord>();
  for (const f of formations) for (const m of f.members) capsules.set(m.record.sessionId, m.record);
  for (const r of standalone) capsules.set(r.sessionId, r);
  return { capsules, formations, standalone };
}

// The acceptance fixture: a team of two running members and one mur's census found ended,
// beside one standalone capsule.
const lead = member("lead", {
  sessionId: "ses_lead",
  capsuleName: "demo-lead",
  capsuleVersion: "0.1.0",
  url: "localhost:41001",
  workdir: "/tmp/team/lead",
  startedAt: "2026-10-22T11:50:00Z",
});
const worker = member("worker", {
  sessionId: "ses_work",
  capsuleName: "demo-worker",
  capsuleVersion: "0.1.0",
  url: "localhost:41002",
  workdir: "/tmp/team/worker",
  startedAt: "2026-10-22T11:55:00Z",
  recordsDir: "/records/ses_work",
});
const reviewer = { name: "reviewer", sessionId: "ses_rev", reason: ENDED_REASON.gone_without_ending };
const team: Formation = { formationId: FRM, members: [lead, worker], ended: { members: [reviewer], unreadableRoots: 0 } };
const solo = capsuleRecord({ sessionId: "ses_solo", capsuleName: "solo", capsuleVersion: "1.0.0", url: "localhost:42000" });
const S1 = machine([team], [solo]);

describe("S1: the acceptance fixture, in nexus's words", () => {
  test("the summary counts running and ended members", () => {
    assert.deepEqual(formationCounts(team), { running: 2, notAnswering: 0, ended: 1 });
    assert.equal(formationSummary(team), "2 running · 1 ended");
  });

  test("formatFormationsList is the heading and one line naming the members and the full id", () => {
    assert.deepEqual(formatFormationsList(S1.formations), [
      "Teams running on this machine:",
      `  lead, worker — 2 running · 1 ended  (nexus --formation ${FRM})`,
    ]);
    assert.deepEqual(formatFormationsList([]), []);
  });

  test("formatFormationMembers lists lead, worker, then reviewer ended with its reason, then the note", () => {
    const lines = formatFormationMembers(team);
    assert.deepEqual(lines, [
      `Team ${FRM}: 2 running · 1 ended`,
      "  lead      demo-lead@0.1.0    running  ses_lead  localhost:41001",
      "  worker    demo-worker@0.1.0  running  ses_work  localhost:41002",
      "  reviewer  ended  ses_rev  it recorded no end: it was killed outright, its records could not be read, or it never wrote one",
      "Ended members are the ones mur found; a member that left no record or trace where mur looks is not shown.",
    ]);
  });

  test("formatFormationMembers from a mur that does not report ended members ends with that note", () => {
    assert.deepEqual(formatFormationMembers({ ...team, ended: undefined }), [
      `Team ${FRM}: 2 running · ended unknown`,
      "  lead    demo-lead@0.1.0    running  ses_lead  localhost:41001",
      "  worker  demo-worker@0.1.0  running  ses_work  localhost:41002",
      "This mur does not report members that have ended, so none is shown.",
    ]);
  });

  test("memberDetailLines for worker name its session, address, folder and team, and nothing to act on", () => {
    const lines = memberDetailLines(team, worker, NOW);
    assert.deepEqual(lines, [
      "Runs     demo-worker@0.1.0",
      "Status   running",
      "Session  ses_work",
      "Address  localhost:41002",
      "Started  5m ago",
      "Folder   /tmp/team/worker",
      "Records  /records/ses_work",
      `Team     ${FRM}`,
    ]);
  });

  test("memberDetailLines for the ended reviewer say why it ended", () => {
    assert.deepEqual(memberDetailLines(team, reviewer, NOW), [
      "Status   ended: it recorded no end: it was killed outright, its records could not be read, or it never wrote one",
      "Session  ses_rev",
      `Team     ${FRM}`,
    ]);
  });

  test("the piped --resume prints the Teams block, then the empty state naming only the standalone capsule", () => {
    const lines = formatSessionsList([], NOW, { workdir: "/w", unrecorded: [solo], formations: S1.formations });
    assert.deepEqual(lines.slice(0, 3), [
      "Teams running on this machine:",
      `  lead, worker — 2 running · 1 ended  (nexus --formation ${FRM})`,
      "",
    ]);
    assert.equal(lines[3], "No session of this project has a conversation to continue.");
    const live = lines.slice(lines.indexOf("Live capsules on this machine that no listed conversation accounts for:") + 1);
    assert.deepEqual(live, ["  solo  nexus --url localhost:42000"]);
  });

  test("without teams the piped --resume is unchanged", () => {
    assert.deepEqual(
      formatSessionsList([], NOW, { workdir: "/w", unrecorded: [solo], formations: [] }),
      formatSessionsList([], NOW, { workdir: "/w", unrecorded: [solo] }),
    );
  });

  test("no line anywhere says entry", () => {
    const all = [
      ...formatFormationsList(S1.formations),
      ...formatFormationMembers(team),
      ...memberDetailLines(team, lead, NOW),
      ...memberDetailLines(team, worker, NOW),
      ...memberDetailLines(team, reviewer, NOW),
    ];
    for (const line of all) assert.doesNotMatch(line, /entry/i, line);
  });

  test("a team starts when its earliest listed member did", () => {
    assert.equal(formationStartedAt(team)?.toISOString(), "2026-10-22T11:50:00.000Z");
  });
});

describe("memberNames", () => {
  test("named members, then +N unnamed", () => {
    const f: Formation = {
      formationId: FRM,
      members: [member("coder", { sessionId: "ses_2" }), member("lead", { sessionId: "ses_3" }), member(undefined, { sessionId: "ses_1" })],
      ended: { members: [], unreadableRoots: 0 },
    };
    assert.equal(memberNames(f), "coder, lead, +1 unnamed");
    assert.equal(memberLabel(f.members[2]), "unnamed member");
  });

  test("past max names, +N more stands for the rest; ended members are not named", () => {
    const names = ["a1", "a2", "a3", "a4", "a5", "a6"];
    const f: Formation = {
      formationId: FRM,
      members: [...names.map((n, i) => member(n, { sessionId: `ses_${i}` })), member(undefined, { sessionId: "ses_x" })],
      ended: { members: [{ name: "gone", sessionId: "ses_g", reason: "r" }], unreadableRoots: 0 },
    };
    assert.equal(memberNames(f), "a1, a2, a3, a4, +2 more, +1 unnamed");
    assert.equal(memberNames(f, 2), "a1, a2, +4 more, +1 unnamed");
    assert.equal(memberNames(team), "lead, worker");
  });
});

describe("S6: resolveFormation and formationFlagConflict", () => {
  const withEnded = machine([team], [solo]);
  const running = `Teams running on this machine:\n  lead, worker — 2 running · 1 ended  (nexus --formation ${FRM})`;

  function reader(m: MachineCapsules) {
    let reads = 0;
    return { read: async () => { reads++; return m; }, reads: () => reads };
  }

  test("the id, and the id with surrounding spaces, show the team after one read", async () => {
    for (const given of [FRM, `  ${FRM}\n`]) {
      const r = reader(withEnded);
      const outcome = await resolveFormation(given, r.read);
      assert.equal(outcome.kind, "show");
      if (outcome.kind === "show") assert.equal(outcome.formation, team);
      assert.equal(r.reads(), 1);
    }
  });

  const cases: Array<[name: string, given: string, m: MachineCapsules, message: string]> = [
    ["an empty id", "", withEnded, `nexus --formation needs a team id (frm_…).\n${running}`],
    [
      "a short id",
      "frm_123",
      withEnded,
      `"frm_123" is not a team id: a team id is frm_ followed by 32 lowercase hex digits, as mur ps prints it.\n${running}`,
    ],
    [
      "an uppercase id",
      FRM.toUpperCase(),
      withEnded,
      `"${FRM.toUpperCase()}" is not a team id: a team id is frm_ followed by 32 lowercase hex digits, as mur ps prints it.\n${running}`,
    ],
    [
      "an unknown well-formed id",
      formationId("0"),
      withEnded,
      `No team ${formationId("0")} is running on this machine: it has ended, or it never ran here.\n${running}`,
    ],
    ["an empty id against an empty machine", "", machine([]), "nexus --formation needs a team id (frm_…).\nNo team is running on this machine."],
  ];
  for (const [name, given, m, message] of cases) {
    test(`${name} is an error saying which`, async () => {
      assert.deepEqual(await resolveFormation(given, reader(m).read), { kind: "error", message });
    });
  }

  test("the id pattern is frm_ and 32 lowercase hex digits", () => {
    assert.ok(FORMATION_ID_PATTERN.test(FRM));
    assert.ok(!FORMATION_ID_PATTERN.test(FRM + "0"));
    assert.ok(!FORMATION_ID_PATTERN.test(FRM.toUpperCase()));
  });

  test("formationFlagConflict refuses --url, --resume and --continue, and nothing else", () => {
    const message = "--formation cannot be combined with --url, --resume or --continue: it only shows a running team.";
    assert.equal(formationFlagConflict({ url: "localhost:1" }), message);
    assert.equal(formationFlagConflict({ resume: "" }), message);
    assert.equal(formationFlagConflict({ resume: "ses_x" }), message);
    assert.equal(formationFlagConflict({ continue: true }), message);
    assert.equal(formationFlagConflict({ continue: false }), undefined);
    assert.equal(formationFlagConflict({}), undefined);
  });
});

describe("the ended part of a summary: absent is never zero", () => {
  const unnamedEnded = { name: undefined, sessionId: "ses_0", reason: ENDED_REASON.ended };

  test("a census with members counts them", () => {
    assert.equal(formationSummary(team), "2 running · 1 ended");
    assert.equal(formationSummary({ ...team, ended: { members: [reviewer, unnamedEnded], unreadableRoots: 0 } }), "2 running · 2 ended");
  });

  test("an empty census says nothing about ended members", () => {
    const f: Formation = { ...team, ended: { members: [], unreadableRoots: 0 } };
    assert.equal(formationSummary(f), "2 running");
    assert.deepEqual(formationCounts(f), { running: 2, notAnswering: 0, ended: 0 });
  });

  test("no census is ended unknown, never a zero", () => {
    const f: Formation = { ...team, ended: undefined };
    assert.equal(formationSummary(f), "2 running · ended unknown");
    assert.deepEqual(formationCounts(f), { running: 2, notAnswering: 0, ended: 0 });
  });

  test("liveSummary counts census members and members seen ended", () => {
    const states = new Map<string, MemberState>([
      ["ses_lead", { kind: "working", tasks: 1 }],
      ["ses_work", { kind: "ended", reason: "no process holds pid 7" }],
    ]);
    assert.equal(liveSummary(team, (id) => states.get(id)), "1 working · 2 ended");
    assert.equal(liveSummary({ ...team, ended: { members: [], unreadableRoots: 0 } }, (id) => states.get(id)), "1 working · 1 ended");
  });

  test("liveSummary with no census: members seen ended, more unknown; none seen, ended unknown, before checking", () => {
    const f: Formation = { ...team, ended: undefined };
    const ended = new Map<string, MemberState>([
      ["ses_lead", { kind: "working", tasks: 1 }],
      ["ses_work", { kind: "ended", reason: "no process holds pid 7" }],
    ]);
    assert.equal(liveSummary(f, (id) => ended.get(id)), "1 working · 1 ended, more unknown");
    const checking = new Map<string, MemberState>([["ses_lead", { kind: "idle" }]]);
    assert.equal(liveSummary(f, (id) => checking.get(id)), "1 idle · ended unknown · 1 checking");
  });
});

describe("endedNote", () => {
  test("no census: this mur does not report them", () => {
    assert.equal(endedNote({ ...team, ended: undefined }), "This mur does not report members that have ended, so none is shown.");
  });

  test("unreadable roots: some may not be shown, with place or places", () => {
    assert.equal(
      endedNote({ ...team, ended: { members: [reviewer], unreadableRoots: 1 } }),
      "mur could not read 1 place it looks for members that have ended, so some may not be shown.",
    );
    assert.equal(
      endedNote({ ...team, ended: { members: [], unreadableRoots: 2 } }),
      "mur could not read 2 places it looks for members that have ended, so some may not be shown.",
    );
  });

  test("a census read in full: the ones mur found", () => {
    const note = "Ended members are the ones mur found; a member that left no record or trace where mur looks is not shown.";
    assert.equal(endedNote(team), note);
    assert.equal(endedNote({ ...team, ended: { members: [], unreadableRoots: 0 } }), note);
  });
});

describe("teamHasEnded and teamEndedLine", () => {
  const ended: MemberState = { kind: "ended", reason: "no process holds pid 7" };
  const states = (entries: [string, MemberState][]) => {
    const map = new Map(entries);
    return (id: string) => map.get(id);
  };

  test("every listed member ended: the team has ended", () => {
    assert.equal(teamHasEnded(team, states([["ses_lead", ended], ["ses_work", ended]])), true);
    assert.equal(teamHasEnded({ ...team, ended: undefined }, states([["ses_lead", ended], ["ses_work", ended]])), true);
  });

  test("a member working, idle, not answering or not probed yet: the team has not ended", () => {
    for (const other of [{ kind: "working", tasks: 1 }, { kind: "idle" }] as MemberState[]) {
      assert.equal(teamHasEnded(team, states([["ses_lead", ended], ["ses_work", other]])), false, other.kind);
    }
    assert.equal(teamHasEnded(team, states([["ses_lead", ended]])), false, "unprobed");
    const quiet = { ...team, members: [team.members[0], member("worker", { sessionId: "ses_work" }, "not-answering")] };
    assert.equal(teamHasEnded(quiet, states([["ses_lead", ended]])), false, "not answering");
  });

  test("census members alone never make a team ended", () => {
    assert.equal(teamHasEnded(team, states([])), false);
    assert.equal(teamHasEnded({ formationId: FRM, members: [], ended: { members: [reviewer], unreadableRoots: 0 } }, states([])), false);
  });

  test("teamEndedLine names the team", () => {
    assert.equal(teamEndedLine(FRM), `Team ${FRM} has ended: none of its members is running.`);
  });
});

describe("the lead: the member mur names as the team's entry member", () => {
  const ledLead = member("lead", { ...lead.record, formationEntry: true });
  const led: Formation = { ...team, members: [ledLead, worker], entryMember: "lead" };
  const reviewing = member("reviewer", { sessionId: "ses_revl", capsuleName: "demo-reviewer", url: "localhost:41003" });
  const ROLE = "Role     lead: the team's task goes to it";

  function allLines(f: Formation): string[] {
    return [
      memberNames(f),
      ...formatFormationsList([f]),
      ...formatFormationMembers(f),
      ...f.members.flatMap((m) => [leadLabel(f, m), ...memberDetailLines(f, m, NOW)]),
      ...(f.ended?.members ?? []).flatMap((m) => [leadLabel(f, m), ...memberDetailLines(f, m, NOW)]),
    ];
  }

  test("the mark is (lead)", () => {
    assert.equal(LEAD_MARK, "(lead)");
  });

  test("memberNames names the lead first, marked, then the others in member order", () => {
    const f: Formation = { ...led, members: [ledLead, reviewing, worker] };
    assert.equal(memberNames(f), "lead (lead), reviewer, worker");
    assert.equal(memberNames(led), "lead (lead), worker");
  });

  test("in a six-member team whose lead sorts last, the lead is still named first and counts toward max", () => {
    const names = ["a1", "a2", "a3", "a4", "a5"];
    const f: Formation = {
      formationId: FRM,
      members: [
        ...names.map((n, i) => member(n, { sessionId: `ses_${i}` })),
        member("zed", { sessionId: "ses_z", formationEntry: true }),
      ],
      ended: { members: [], unreadableRoots: 0 },
      entryMember: "zed",
    };
    assert.equal(memberNames(f), "zed (lead), a1, a2, a3, +2 more");
  });

  test("leadLabel marks only the lead", () => {
    assert.equal(leadLabel(led, ledLead), "lead (lead)");
    assert.equal(leadLabel(led, worker), "worker");
    assert.equal(leadLabel(led, reviewer), "reviewer");
    assert.equal(isLead(led, ledLead), true);
    assert.equal(isLead(led, worker), false);
    assert.equal(isLead(led, reviewer), false);
  });

  test("formatFormationMembers marks the lead's row, padded to the widest marked label", () => {
    assert.deepEqual(formatFormationMembers(led), [
      `Team ${FRM}: 2 running · 1 ended`,
      "  lead (lead)  demo-lead@0.1.0    running  ses_lead  localhost:41001",
      "  worker       demo-worker@0.1.0  running  ses_work  localhost:41002",
      "  reviewer     ended  ses_rev  it recorded no end: it was killed outright, its records could not be read, or it never wrote one",
      "Ended members are the ones mur found; a member that left no record or trace where mur looks is not shown.",
    ]);
  });

  test("memberDetailLines gives the lead a Role line right after Status, and no one else", () => {
    const lines = memberDetailLines(led, ledLead, NOW);
    assert.deepEqual(lines.slice(0, 3), ["Runs     demo-lead@0.1.0", "Status   running", ROLE]);
    assert.equal(lines.filter((l) => l.startsWith("Role")).length, 1);
    assert.deepEqual(memberDetailLines(led, ledLead, NOW, "checking").slice(1, 3), ["Status   checking…", ROLE]);
    assert.deepEqual(memberDetailLines(led, worker, NOW), memberDetailLines(team, worker, NOW));
    assert.deepEqual(memberDetailLines(led, reviewer, NOW), memberDetailLines(team, reviewer, NOW));
  });

  test("an ended lead is marked on its row and given a Role line when mur names it and no listed member is the entry", () => {
    const goneLead = { name: "lead", sessionId: "ses_gl", reason: ENDED_REASON.gone_without_ending };
    const f: Formation = { formationId: FRM, members: [worker], ended: { members: [goneLead, reviewer], unreadableRoots: 0 }, entryMember: "lead" };
    assert.equal(isLead(f, goneLead), true);
    assert.equal(isLead(f, reviewer), false);
    assert.deepEqual(formatFormationMembers(f).slice(1, 4), [
      "  worker       demo-worker@0.1.0  running  ses_work  localhost:41002",
      `  lead (lead)  ended  ses_gl  ${ENDED_REASON.gone_without_ending}`,
      `  reviewer     ended  ses_rev  ${ENDED_REASON.gone_without_ending}`,
    ]);
    assert.deepEqual(memberDetailLines(f, goneLead, NOW), [
      `Status   ended: ${ENDED_REASON.gone_without_ending}`,
      ROLE,
      "Session  ses_gl",
      `Team     ${FRM}`,
    ]);
    assert.equal(memberNames(f), "worker", "ended members are never named in the title");
  });

  test("not marked: two ended members of the name, an ended namesake of a listed lead, a listed namesake that is not the entry", () => {
    const g1 = { name: "lead", sessionId: "ses_g1", reason: "r" };
    const g2 = { name: "lead", sessionId: "ses_g2", reason: "r" };
    const twice: Formation = { formationId: FRM, members: [worker], ended: { members: [g1, g2], unreadableRoots: 0 }, entryMember: "lead" };
    assert.equal(isLead(twice, g1), false);
    assert.equal(isLead(twice, g2), false);

    const namesake: Formation = { ...led, ended: { members: [g1], unreadableRoots: 0 } };
    assert.equal(isLead(namesake, g1), false);
    assert.equal(isLead(namesake, ledLead), true);

    const byName: Formation = { ...team, entryMember: "lead" };
    assert.equal(isLead(byName, lead), false);
    for (const line of allLines(twice)) assert.ok(!line.includes(LEAD_MARK), line);
    for (const line of allLines(byName)) assert.ok(!line.includes(LEAD_MARK), line);
  });

  test("a team without a lead has no (lead), no Role line, and the words entry member nowhere", () => {
    assert.equal("entryMember" in team, false);
    for (const line of allLines(team)) {
      assert.ok(!line.includes(LEAD_MARK), line);
      assert.ok(!line.startsWith("Role"), line);
    }
    for (const line of [...allLines(team), ...allLines(led)]) assert.doesNotMatch(line, /entry member/i, line);
  });

  test("an unnamed lead's row reads unnamed member (lead), and memberNames counts it in +N unnamed", () => {
    const anon = member(undefined, { sessionId: "ses_anon", capsuleName: "demo-anon", url: "localhost:41009", formationEntry: true });
    const f: Formation = { formationId: FRM, members: [worker, anon], ended: { members: [], unreadableRoots: 0 } };
    assert.equal(leadLabel(f, anon), "unnamed member (lead)");
    assert.equal(memberNames(f), "worker, +1 unnamed");
    assert.ok(formatFormationMembers(f).some((l) => l.startsWith("  unnamed member (lead)  demo-anon@0.1.0")));
  });
});
