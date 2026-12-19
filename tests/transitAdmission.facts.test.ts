// The facts admission reads, gathered from a real board and a real tmpdir
// provider, and explainAdmission's answer for one card.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { formatWait, providerKey, type WorkspaceCount } from "../src/transit/admission/index.js";
import { openBoard, type BoardService, type Card } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import { explainAdmission, gatherAdmissionFacts, requiredKinds, WorkspaceHolders, type ProviderFor } from "../src/transit/run/index.js";
import { createWorkspaceProvider, type WorkspaceProvider } from "../src/transit/workspace/index.js";
import { produce, setStageKeys } from "./support/intervene.js";
import { loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type SeedCard } from "./support/transitRun.js";

async function setup(spec: RunProjectSpec, cards: SeedCard[]) {
  const project = makeRunProject(spec);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const seeded = await seedCards(board, cards);
  const providerFor: ProviderFor = (p) => createWorkspaceProvider({ type: p.type, config: p.config }, { projectDir: project.dir });
  return { ...project, board, preset, seeded, providerFor };
}

function holdersOf(count: WorkspaceCount | undefined): string[] {
  assert.ok(count !== undefined && "holders" in count, JSON.stringify(count));
  return [...count.holders].sort();
}

function keyOf(preset: Preset): string {
  return providerKey(preset.stages[0].effectiveWorkspaceProvider);
}

async function factsFor(board: BoardService, preset: Preset, holders: WorkspaceHolders) {
  return gatherAdmissionFacts({ board, preset, machine: null, holders });
}

test("holders are the cards with a workspace record, counted once until reset", async () => {
  const s = await setup({ workspaceBudget: 1, stages: [{ name: "Build" }, { name: "Check" }] }, [
    { title: "One", stage: "Build" },
    { title: "Two", stage: "Build" },
  ]);
  try {
    const [c1, c2] = s.seeded;
    const provider = (await s.providerFor(s.preset.stages[0].effectiveWorkspaceProvider))!;
    const { handle } = await provider.provision({ cardId: c1.cardId, stage: "Build" });
    const holders = new WorkspaceHolders(s.providerFor);
    const key = keyOf(s.preset);
    assert.deepEqual(holdersOf((await factsFor(s.board, s.preset, holders)).workspaces.get(key)), [c1.cardId]);
    assert.equal((await factsFor(s.board, s.preset, holders)).workspaces.size, 1, "Build and Check share one provider key");

    holders.noteProvisioned(s.preset.stages[0].effectiveWorkspaceProvider, c2.cardId);
    assert.deepEqual(holdersOf((await factsFor(s.board, s.preset, holders)).workspaces.get(key)), [c1.cardId, c2.cardId].sort());

    const torn = await provider.teardown(handle);
    assert.equal(torn.outcome, "removed");
    assert.equal(holdersOf((await factsFor(s.board, s.preset, holders)).workspaces.get(key)).length, 2, "cached until reset");
    holders.reset();
    assert.deepEqual(holdersOf((await factsFor(s.board, s.preset, holders)).workspaces.get(key)), []);
  } finally {
    await s.board.close();
  }
});

test("a provider that cannot be made is a problem, and the budget rule refuses on it", async () => {
  const s = await setup({ workspaceBudget: 1, stages: [{ name: "Build" }] }, [{ title: "One", stage: "Build" }]);
  try {
    const failing: ProviderFor = async () => {
      throw new Error("the root is not writable");
    };
    const facts = await factsFor(s.board, s.preset, new WorkspaceHolders(failing));
    assert.deepEqual(facts.workspaces.get(keyOf(s.preset)), { problem: "the root is not writable" });
    const explained = await explainAdmission({ board: s.board, preset: s.preset, cardId: s.seeded[0].cardId, providerFor: failing });
    assert.equal(explained?.decision.admitted, false);
    assert.equal(
      !explained!.decision.admitted && formatWait(explained!.decision.wait),
      "workspace-budget: the tmpdir workspace provider's budget cannot be counted: the root is not writable; released when the provider can be read again",
    );
  } finally {
    await s.board.close();
  }
});

test("explainAdmission: an idle card behind an unfinished dependency waits at dispatch", async () => {
  const s = await setup({ stages: [{ name: "Build" }, { name: "Check" }] }, [
    { title: "First", stage: "Build" },
    { title: "Second", stage: "Build", dependsOn: [0] },
  ]);
  try {
    const explained = await explainAdmission({ board: s.board, preset: s.preset, cardId: s.seeded[1].cardId });
    assert.equal(explained?.point, "dispatch");
    assert.equal(explained?.destination.name, "Build");
    assert.ok(explained && !explained.decision.admitted);
    assert.equal(
      formatWait(explained.decision.wait),
      'dependencies: 1 of 1 dependencies has not cleared Build; held by #1 "First" (Build); released when each has moved past Build',
    );
    const first = await explainAdmission({ board: s.board, preset: s.preset, cardId: s.seeded[0].cardId });
    assert.deepEqual(first?.decision, { admitted: true });
  } finally {
    await s.board.close();
  }
});

test("explainAdmission: a finished card whose next stage is full waits to enter it", async () => {
  const s = await setup({ stages: [{ name: "Build" }, { name: "Check", roster: null, stageSlots: 1 }] }, [
    { title: "Resident", stage: "Check" },
    { title: "Ready", stage: "Build" },
  ]);
  try {
    await s.board.write((tx) => tx.setCardStatus(s.seeded[1].cardId, "complete"));
    const explained = await explainAdmission({ board: s.board, preset: s.preset, cardId: s.seeded[1].cardId });
    assert.equal(explained?.point, "enter");
    assert.equal(explained?.destination.name, "Check");
    assert.ok(explained && !explained.decision.admitted);
    assert.equal(explained.decision.wait.rule, "stage-slots");
    assert.equal(
      formatWait(explained.decision.wait),
      'stage-slots: Check holds 1 of 1 cards (stage_slots); held by #1 "Resident" (Check); released when a card leaves Check',
    );
    // The resident sits at a stage where nothing runs: admission has nothing to say about it.
    assert.equal(await explainAdmission({ board: s.board, preset: s.preset, cardId: s.seeded[0].cardId }), null);
  } finally {
    await s.board.close();
  }
});

test("explainAdmission: null for a card held at a manual stage, a stalled card and an archived card", async () => {
  const s = await setup({ stages: [{ name: "Sign", advanceOn: "manual" }, { name: "Build" }, { name: "Check" }] }, [
    { title: "Signed", stage: "Sign" },
    { title: "Stalled", stage: "Build" },
    { title: "Archived", stage: "Build" },
  ]);
  try {
    const [held, stalled, archived] = s.seeded;
    await s.board.write((tx) => {
      tx.setCardStatus(held.cardId, "complete");
      tx.setCardStatus(stalled.cardId, "stalled");
      tx.appendEvent({ cardId: stalled.cardId, kind: "card-stalled", needsHuman: true, reason: "stalled for the test" });
      tx.archiveCard(archived.cardId);
    });
    for (const card of s.seeded) {
      assert.equal(await explainAdmission({ board: s.board, preset: s.preset, cardId: card.cardId }), null, card.title);
    }
  } finally {
    await s.board.close();
  }
});

test("holdings: what each non-archived card holds, read only when some stage requires something", async () => {
  const spec: RunProjectSpec = {
    deliverableKinds: ["specification", "plan"],
    cardFields: ["commit_type", "source_doc", "ticket"],
    stages: [
      { name: "Build", produces: ["specification", "plan"] },
      { name: "Check", requires: ["specification"], requiresFields: ["commit_type"] },
    ],
  };
  const s = await setup(spec, [
    { title: "Held", stage: "Build" },
    { title: "Bare", stage: "Build" },
    { title: "Archived", stage: "Build" },
  ]);
  try {
    const [held, bare, archived] = s.seeded;
    await produce(s.board, held.cardId, "Build", [
      { name: "spec", kind: "specification" },
      { name: "spec-2", kind: "specification" },
    ]);
    await produce(s.board, archived.cardId, "Build", [{ name: "spec", kind: "specification" }]);
    await s.board.write((tx) => {
      tx.setField(held.cardId, { name: "commit_type", type: "text", value: "feat" });
      tx.setField(held.cardId, { name: "source_doc", type: "text", value: "  " });
      tx.setField(held.cardId, { name: "ticket", type: "text", value: null });
      tx.archiveCard(archived.cardId);
    });
    const facts = await factsFor(s.board, s.preset, new WorkspaceHolders(s.providerFor));
    assert.deepEqual([...facts.holdings.keys()].sort(), [held.cardId, bare.cardId].sort());
    const h = facts.holdings.get(held.cardId)!;
    assert.deepEqual([...h.kinds], ["specification"]);
    assert.deepEqual([...h.filled], ["commit_type"]);
    const b = facts.holdings.get(bare.cardId)!;
    assert.deepEqual([b.kinds.size, b.filled.size], [0, 0]);

    const plain = await loadTestPreset(makeRunProject({ ...spec, stages: [{ name: "Build" }, { name: "Check" }] }).presetFile);
    assert.equal((await factsFor(s.board, plain, new WorkspaceHolders(s.providerFor))).holdings.size, 0);
  } finally {
    await s.board.close();
  }
});

test("holdings: a required kind whose local file is gone is not held, and only required kinds are checked", async () => {
  const spec: RunProjectSpec = {
    deliverableKinds: ["specification", "plan"],
    stages: [
      { name: "Build", produces: ["specification", "plan"] },
      { name: "Check", requires: ["specification"] },
    ],
  };
  const s = await setup(spec, [
    { title: "Gone", stage: "Build" },
    { title: "Present", stage: "Build" },
  ]);
  try {
    const [gone, present] = s.seeded;
    const holders = new WorkspaceHolders(s.providerFor);
    const wsOf = async (cardId: string) => (await holders.workspacePath(s.preset.stages[0].effectiveWorkspaceProvider, cardId, "Build"))!;
    const goneWs = await wsOf(gone.cardId);
    const presentWs = await wsOf(present.cardId);
    assert.equal(goneWs, path.join(s.workspaceRoot, gone.cardId));
    fs.mkdirSync(presentWs, { recursive: true });
    fs.writeFileSync(path.join(presentWs, "spec.md"), "# spec\n");
    await produce(s.board, gone.cardId, "Build", [
      { name: "spec.md", kind: "specification", uri: "spec.md" },
      { name: "plan.md", kind: "plan", uri: "plan.md" },
    ]);
    await produce(s.board, present.cardId, "Build", [
      { name: "spec.md", kind: "specification", uri: "spec.md" },
      { name: "link", kind: "specification", uri: "https://example.test/spec" },
    ]);

    const facts = await factsFor(s.board, s.preset, holders);
    const g = facts.holdings.get(gone.cardId)!;
    assert.deepEqual([...g.kinds], ["plan"], "plan's file is gone too, but plan is not required, so it is not checked");
    assert.deepEqual(g.gone, [{ kind: "specification", name: "spec.md", producedBy: "Build", path: path.join(goneWs, "spec.md") }]);
    const p = facts.holdings.get(present.cardId)!;
    assert.deepEqual([...p.kinds], ["specification"]);
    assert.deepEqual(p.gone, []);
    assert.equal(await holders.workspacePath({ type: "none", budget: null, config: null } as never, gone.cardId, "Build"), null);
  } finally {
    await s.board.close();
  }
});

test("S11: WorkspaceHolders counts an archived card's present workspace and a missing one, never an absent one", async () => {
  const states = new Map<string, "present" | "missing" | "absent">([
    ["crd_archived", "present"],
    ["crd_missing", "missing"],
    ["crd_absent", "absent"],
  ]);
  const fake = {
    kind: "tmpdir",
    locate: (req: { cardId: string }) => ({ path: `/ws/${req.cardId}` }),
    describe: async (handle: { path: string }) => ({ state: states.get(path.basename(handle.path))!, detail: {} }),
  } as unknown as WorkspaceProvider;
  const card = (cardId: string, number: number, archivedAt: number | null) =>
    ({ cardId, number, title: cardId, stage: "Done", archivedAt }) as unknown as Card;
  const holders = new WorkspaceHolders(async () => fake);
  const count = await holders.count({ type: "tmpdir", budget: 1, config: { root: "/ws" } }, [
    card("crd_archived", 1, 5),
    card("crd_missing", 2, null),
    card("crd_absent", 3, null),
  ]);
  assert.deepEqual(holdersOf(count), ["crd_archived", "crd_missing"]);
});

test("holdings: a preset whose only trigger is skip_if reads them, with field values trimmed; one with none of the three reads none", async () => {
  const spec: RunProjectSpec = {
    deliverableKinds: ["proof-plan", "code-plan"],
    cardFields: ["change", "ticket"],
    stages: [
      { name: "Plan", script: true, produces: ["proof-plan", "code-plan"] },
      { name: "Build", script: true },
      { name: "Done", roster: null },
    ],
  };
  const project = makeRunProject(spec);
  setStageKeys(project.presetFile, { Build: { skip_if: { fields: { change: "proofs" }, lacks: ["code-plan"] } } });
  const preset = await loadTestPreset(project.presetFile);
  assert.deepEqual(
    preset.stages.map((st) => [st.requires.length, st.requiresFields.length]),
    [
      [0, 0],
      [0, 0],
      [0, 0],
    ],
  );
  assert.deepEqual([...requiredKinds(preset)], ["code-plan"], "skip_if's kinds are checked for gone files");
  const board = await openBoard({ projectDir: project.dir });
  try {
    const [card, other] = await seedCards(board, [
      { title: "Proofs", stage: "Build" },
      { title: "Bare", stage: "Build" },
    ]);
    await board.write((tx) => {
      tx.setField(card.cardId, { name: "change", type: "text", value: "  proofs " });
      tx.setField(card.cardId, { name: "ticket", type: "text", value: " " });
    });
    const providerFor: ProviderFor = (p) => createWorkspaceProvider({ type: p.type, config: p.config }, { projectDir: project.dir });
    const facts = await factsFor(board, preset, new WorkspaceHolders(providerFor));
    assert.deepEqual([...facts.holdings.keys()].sort(), [card.cardId, other.cardId].sort());
    assert.deepEqual([...facts.holdings.get(card.cardId)!.values], [["change", "proofs"]]);
    assert.deepEqual([...facts.holdings.get(card.cardId)!.filled], ["change"]);
    assert.equal(facts.holdings.get(other.cardId)!.values.size, 0);

    const plain = await loadTestPreset(makeRunProject(spec).presetFile);
    assert.equal((await factsFor(board, plain, new WorkspaceHolders(providerFor))).holdings.size, 0);
  } finally {
    await board.close();
  }
});
