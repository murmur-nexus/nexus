// `nexus transit attach`'s resolution: each step gives its target or its exact line,
// over a machine read built by hand.
import { test } from "node:test";
import assert from "node:assert/strict";

import { MurBinaryNotFoundError } from "murmur-sdk-ts";

import type { CapsuleRecord, Formation, FormationMember, MachineCapsules } from "../src/capsuleRegistry.js";
import { murCannotListLines } from "../src/murCannotList.js";
import type { Card } from "../src/transit/board/index.js";
import { cli } from "./support/intervene.js";
import { dispatchedScript } from "./support/transitRun.js";
import { stopScriptGroup } from "../src/transit/run/index.js";
import { resolveCardAttach, type CardAttachOutcome } from "../src/transit/session/attach.js";
import type { CardRun } from "../src/transit/session/cardRun.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const FRM = formationId("c");
const SES = "ses_card12";

function card(over: Partial<Card> = {}): Card {
  return {
    cardId: "crd_x",
    boardId: "brd_x",
    number: 12,
    title: "Teach the dog to sit",
    stage: "Build",
    status: "idle",
    position: 0,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    dependsOn: [],
    touches: [],
    running: true,
    ...over,
  };
}

function run(over: Partial<CardRun> = {}): CardRun {
  return { address: "Build", live: true, id: { kind: "session", sessionId: SES }, acquiredAt: 1, workspace: null, output: null, contextId: null, timing: { startedAt: null, readyAt: null, endedAt: null }, model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null, entrySessionId: null, ...over };
}
const teamRun = (over: Partial<CardRun> = {}) => run({ id: { kind: "formation", formationId: FRM }, ...over });

function member(name: string, over: Partial<CapsuleRecord> = {}, status: FormationMember["status"] = "running"): FormationMember {
  const record = capsuleRecord({ sessionId: `ses_${name}`, formationId: FRM, formationMember: name, ...over });
  return status === "running" ? { name, status, record } : { name, status, reason: "mur could not confirm it is serving its session", record };
}

function machine(opts: { capsules?: CapsuleRecord[]; formations?: Formation[] } = {}): () => Promise<MachineCapsules> {
  const capsules = new Map<string, CapsuleRecord>();
  for (const r of opts.capsules ?? []) capsules.set(r.sessionId, r);
  for (const f of opts.formations ?? []) for (const m of f.members) capsules.set(m.record.sessionId, m.record);
  return async () => ({ capsules, formations: opts.formations ?? [], standalone: opts.capsules ?? [] });
}

function team(members: FormationMember[], ended: { name: string; reason: string }[] = []): Formation {
  return {
    formationId: FRM,
    members,
    ended: { members: ended.map((e) => ({ name: e.name, sessionId: `ses_${e.name}`, reason: e.reason })), unreadableRoots: 0 },
  };
}

const refusedLine = (o: CardAttachOutcome) => {
  assert.equal(o.kind, "refused", JSON.stringify(o));
  return (o as { line: string }).line;
};
const neverRead = async (): Promise<MachineCapsules> => assert.fail("the machine was read");

test("not running: the resume hint, or the team hint when its last run was a team", async () => {
  const stopped = card({ running: false, status: "stalled" });
  assert.equal(
    refusedLine(await resolveCardAttach({ card: stopped, runs: [run({ live: false })] }, { readMachine: neverRead })),
    "card 12 is not running (stalled in Build); nexus transit show 12 says whether its last session can be resumed",
  );
  assert.equal(
    refusedLine(await resolveCardAttach({ card: stopped, runs: [] }, { readMachine: neverRead })),
    "card 12 is not running (stalled in Build); nexus transit show 12 says whether its last session can be resumed",
  );
  assert.equal(
    refusedLine(await resolveCardAttach({ card: stopped, runs: [teamRun({ live: false })] }, { readMachine: neverRead })),
    "card 12 is not running (stalled in Build); its team is not running, so there is nothing to attach to",
  );
});

test("several live runs without --track pass pickRun's refusal through", async () => {
  const line = refusedLine(
    await resolveCardAttach({ card: card(), runs: [run({ address: "Build.a" }), run({ address: "Build.b" })] }, { readMachine: neverRead }),
  );
  assert.match(line, /^card 12 has 2 runs at Build; name one with --track:\n {2}Build\.a {2}ses_card12\n {2}Build\.b {2}ses_card12$/);
});

test("starting: the run has not launched yet", async () => {
  assert.equal(
    refusedLine(await resolveCardAttach({ card: card(), runs: [run({ id: null })] }, { readMachine: neverRead })),
    "card 12 is starting: its run has not launched yet; try again in a moment",
  );
});

test("a single capsule: found, unlisted, and --member refused", async () => {
  const record = capsuleRecord({ sessionId: SES });
  const found = await resolveCardAttach({ card: card(), runs: [run()] }, { readMachine: machine({ capsules: [record] }) });
  assert.equal(found.kind, "ready");
  const target = (found as { target: { kind: string; record: CapsuleRecord; label: string } }).target;
  assert.equal(target.kind, "capsule");
  assert.equal(target.record, record, "the record itself, never a copy");
  assert.equal(target.label, "card 12");

  assert.equal(
    refusedLine(await resolveCardAttach({ card: card(), runs: [run()] }, { readMachine: machine() })),
    "card 12's run ses_card12 is not listed by mur: it has ended, and the next tick routes its result",
  );
  assert.equal(
    refusedLine(await resolveCardAttach({ card: card(), runs: [run()], member: "lead" }, { readMachine: machine({ capsules: [record] }) })),
    "card 12 runs a single capsule at Build; --member names a member of a team",
  );
});

test("a team not listed", async () => {
  assert.equal(
    refusedLine(await resolveCardAttach({ card: card(), runs: [teamRun()] }, { readMachine: machine() })),
    `card 12's team ${FRM} is not running on this machine`,
  );
});

test("the lead is chosen by formationEntry, not by name, when a non-lead is listed first", async () => {
  const alpha = member("alpha");
  const lead = member("zed", { formationEntry: true });
  const named = member("lead");
  const f = team([alpha, named, lead]);
  const o = await resolveCardAttach({ card: card(), runs: [teamRun()] }, { readMachine: machine({ formations: [f] }) });
  assert.deepEqual(o, { kind: "ready", target: { kind: "member", formation: f, member: lead } });
});

test("--member: a listed peer, an ended member, and no such member", async () => {
  const lead = member("lead", { formationEntry: true });
  const worker = member("worker");
  const f = team([lead, worker], [{ name: "critic", reason: "its session recorded its end" }]);
  const read = machine({ formations: [f] });
  assert.deepEqual(await resolveCardAttach({ card: card(), runs: [teamRun()], member: "worker" }, { readMachine: read }), {
    kind: "ready",
    target: { kind: "member", formation: f, member: worker },
  });
  assert.equal(
    refusedLine(await resolveCardAttach({ card: card(), runs: [teamRun()], member: "critic" }, { readMachine: read })),
    `critic of team ${FRM} has ended: its session recorded its end`,
  );
  assert.equal(
    refusedLine(await resolveCardAttach({ card: card(), runs: [teamRun()], member: "nobody" }, { readMachine: read })),
    `team ${FRM} has no member "nobody"; its members: lead (lead), worker`,
  );
});

test("no running lead, and a member that is not answering", async () => {
  const f = team([member("alpha"), member("beta")]);
  assert.equal(
    refusedLine(await resolveCardAttach({ card: card(), runs: [teamRun()] }, { readMachine: machine({ formations: [f] }) })),
    `team ${FRM} has no running lead to attach to; name a member with --member: alpha, beta`,
  );
  const g = team([member("lead", { formationEntry: true, status: "unreachable" }, "not-answering")]);
  assert.equal(
    refusedLine(await resolveCardAttach({ card: card(), runs: [teamRun()] }, { readMachine: machine({ formations: [g] }) })),
    `lead of team ${FRM} is not answering: mur could not confirm it is serving its session`,
  );
});

test("a mur that cannot list is said in nexus's words; any other read error rejects", async () => {
  const err = new MurBinaryNotFoundError();
  const line = refusedLine(
    await resolveCardAttach({ card: card(), runs: [run()] }, { readMachine: async () => Promise.reject(err) }),
  );
  assert.equal(
    line,
    [
      "nexus transit attach needs the capsules running on this machine, and cannot list them.",
      ...murCannotListLines(err, "nexus transit attach 12")!,
    ].join("\n"),
  );
  await assert.rejects(
    resolveCardAttach({ card: card(), runs: [run()] }, { readMachine: async () => Promise.reject(new Error("boom")) }),
    /boom/,
  );
});

test("S12: a script run has no session to attach to, live or ended, and the machine is never read", async () => {
  const output = "/p/.nexus/transit/scripts/crd_1/abcd1234-1.log";
  const script = run({ id: { kind: "script", scriptId: "scr_77_0123abcd" }, output });
  assert.equal(
    refusedLine(await resolveCardAttach({ card: card(), runs: [script] }, { readMachine: neverRead })),
    `card 12's run at Build is a script (scr_77_0123abcd): it has no session to attach to; its output is in ${output}`,
  );
  assert.equal(
    refusedLine(await resolveCardAttach({ card: card({ running: false, status: "stalled" }), runs: [{ ...script, live: false }] }, { readMachine: neverRead })),
    `card 12 is not running (stalled in Build); its last run at Build was a script (scr_77_0123abcd), which has no session to attach to; its output is in ${output}`,
  );
});

test("S12: attach through the CLI on a live script exits 1 with the refusal", async () => {
  const s = await dispatchedScript("sleep 60");
  try {
    const attached = await cli(s.project.dir, ["attach", "1"]);
    assert.equal(attached.code, 1);
    assert.equal(attached.err.trim(), `card 1's run at Build is a script (${s.scriptId}): it has no session to attach to; its output is in ${s.output}`);
  } finally {
    await stopScriptGroup(s.scriptId);
    await s.engine.drain();
    await s.board.close();
  }
});
