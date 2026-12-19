// `nexus transit deliverables <card> --show <kind> [--at <n>]`: one version of
// a deliverable, exactly as it was recorded. The bytes come from git when the
// workspace or its source checkout still holds the recorded blob, else from the
// file when it still holds the recorded bytes; either way they must hash to
// the recorded sha256. Nothing here writes: not the board, not a workspace.
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

import type { Card, Deliverable } from "../board/index.js";
import { EFFECT_DELIVERABLE_KIND, parseAddress, providerAt } from "../preset/index.js";
import { EFFECT_RECORD_SUFFIX, effectRecordDir, readDeliverableFile, resolveDeliverableUri, utcMinute } from "../run/index.js";
import type { InterventionContext } from "./context.js";
import { sha256Hex, errorMessage } from "../../util.js";
import { deliverableVersions, type DeliverableVersion } from "./deliverableVersions.js";
import { cleanText } from "./read.js";
import { workspaceUnder } from "./workspaces.js";

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** What `--show` prints: the bytes for stdout, and the two header lines for stderr. */
export interface ShownDeliverable {
  bytes: Buffer;
  header: [string, string];
}

/** Why `--show` printed nothing: the message after `nexus transit deliverables: `, exit 1. */
export class DeliverableShowRefusal extends Error {}

function refuse(message: string): never {
  throw new DeliverableShowRefusal(message);
}

function stateText(v: DeliverableVersion): string {
  if (v.state === "superseded") return `superseded ${utcMinute(v.deliverable.supersededAt!)}`;
  if (v.state === "replaced") return `replaced by v${v.replacedBy}`;
  return "current";
}

/** The version `--show <kind> [--at <n>]` names: `at`, else the newest current one of the kind. */
function pickVersion(card: Pick<Card, "number">, every: readonly Deliverable[], kind: string, at: number | null): DeliverableVersion {
  const ofKind = deliverableVersions(every).filter((v) => v.deliverable.kind === kind);
  const k = cleanText(kind);
  if (ofKind.length === 0) refuse(`card ${card.number} has no deliverable of kind "${k}"`);
  if (at !== null) {
    const found = ofKind.find((v) => v.version === at);
    if (found === undefined) refuse(`card ${card.number} has ${ofKind.length} versions of ${k}: --at 1 to ${ofKind.length}`);
    return found;
  }
  const current = ofKind.filter((v) => v.state === "current").sort((a, b) => b.version - a.version);
  if (current.length === 0) refuse(`card ${card.number} has no current ${k}; --all lists its versions and --at picks one`);
  return current[0];
}

/** `file`'s real path lies inside `dir`'s real path. */
async function insideReal(dir: string, file: string): Promise<boolean> {
  try {
    const rel = path.relative(await realpath(dir), await realpath(file));
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/**
 * The bytes and header of one version of `kind` on `card`, or a
 * `DeliverableShowRefusal`. `presetFile` is where the preset was looked for,
 * named when it is needed and did not load.
 */
export async function loadShownDeliverable(
  ctx: InterventionContext,
  card: Card,
  kind: string,
  at: number | null,
  presetFile: string,
): Promise<ShownDeliverable> {
  const v = pickVersion(card, await ctx.board.listDeliverables(card.cardId, { includeSuperseded: true }), kind, at);
  const d = v.deliverable;
  const c = d.content;
  const label = `card ${card.number}'s ${cleanText(kind)} v${v.version}`;
  const uri = cleanText(d.uri);
  if (SCHEME.test(d.uri) && !d.uri.startsWith("file://")) refuse(`${label} is a URL, not a file: ${uri}`);
  if (c.sha256 === null) {
    if (c.contentNote === null) refuse(`${label} was attached before nexus kept content hashes, so which content it had is not known`);
    refuse(`${label} has no recorded content to compare against: ${cleanText(c.contentNote)}`);
  }
  const recorded = c.sha256;

  // The producer's workspace: where a relative uri resolves, and whose provider reads the blob.
  const relative = !d.uri.startsWith("file://") && !path.isAbsolute(d.uri);
  const needsWorkspace = c.gitBlob !== null || relative;
  let workspace: Awaited<ReturnType<typeof workspaceUnder>> = null;
  if (ctx.preset === null) {
    if (needsWorkspace) refuse(`${label} needs the preset to find its workspace, and no preset loaded from ${presetFile}`);
  } else {
    const { stage: stageName, track } = parseAddress(d.producedBy);
    const stage = ctx.preset.stages.find((s) => s.name === stageName);
    if (stage === undefined) {
      if (needsWorkspace) refuse(`${label} was produced by ${d.producedBy}, which the preset ${presetFile} has no stage for, so its workspace is not known`);
    } else {
      try {
        workspace = await workspaceUnder(ctx, card, providerAt(stage, track), d.producedBy);
      } catch (err) {
        if (needsWorkspace) refuse(`${label}'s workspace could not be found: ${errorMessage(err)}`);
      }
    }
  }

  const header1 = `card ${card.number} ${cleanText(kind)} v${v.version} from ${d.producedBy} (${stateText(v)}): ${uri}`;
  const header2 = (source: string) => `sha256 ${recorded} · ${c.size ?? "?"} bytes · ${source}`;

  let missing: string[] | null = null;
  if (c.gitBlob !== null && workspace !== null) {
    const read = await workspace.provider.readBlob(workspace.handle, c.gitBlob);
    if (read !== null && "bytes" in read) {
      const got = sha256Hex(read.bytes);
      if (got !== recorded) {
        refuse(`${label}: blob ${c.gitBlob} in ${read.from} hashes to sha256 ${got}, but sha256 ${recorded} was recorded`);
      }
      const when = c.gitCommit !== null ? `commit ${c.gitCommit}` : `not committed when recorded: ${cleanText(c.commitNote ?? "no commit")}`;
      return { bytes: read.bytes, header: [header1, header2(`read from blob ${c.gitBlob} in ${read.from} (${when})`)] };
    }
    if (read !== null) missing = read.missing.map(cleanText);
  }

  const notHeld = missing === null ? ", and no commit holds what was recorded" : `; ${missing.join("; ")}`;
  const resolved = resolveDeliverableUri(d.uri, workspace?.handle.path ?? null);
  if ("problem" in resolved) refuse(`${label} cannot be read: ${cleanText(resolved.problem)}${notHeld}`);
  const file = resolved.path;
  const shown = cleanText(file);
  // An effect record is nexus's own file, in the card's scripts folder beside its run output, never in a workspace.
  const effectRecord =
    d.kind === EFFECT_DELIVERABLE_KIND && file.endsWith(EFFECT_RECORD_SUFFIX) && (await insideReal(effectRecordDir(ctx.projectDir, card.cardId), file));
  if (workspace !== null && !effectRecord && !(await insideReal(workspace.handle.path, file))) {
    const gone = await lstat(file).then(
      () => false,
      () => true,
    );
    if (gone) refuse(`${label} was overwritten: ${shown} no longer exists${notHeld}`);
    refuse(`${label} names ${shown}, outside its workspace ${cleanText(workspace.handle.path)}; nexus reads only files inside it${notHeld}`);
  }
  const now = await readDeliverableFile(file);
  if (!("sha256" in now)) {
    if (now.problem === `${file} does not exist`) refuse(`${label} was overwritten: ${shown} no longer exists${notHeld}`);
    refuse(`${label} was overwritten: ${cleanText(now.problem)}${notHeld}`);
  }
  if (now.sha256 !== recorded) {
    refuse(
      `${label} was overwritten: ${shown} now holds other content (sha256 ${now.sha256.slice(0, 12)}, recorded ${recorded.slice(0, 12)})${notHeld}`,
    );
  }
  return { bytes: now.bytes, header: [header1, header2(`read from ${shown}, which still holds it`)] };
}
