// Reads the versions `mur` pinned out of murmur.lock, the YAML serde_yaml writes:
//
//   lock_version: 3
//   artifacts:
//   - name: murmur/tool-read
//     resolved_version: 0.1.0
//     sha256:
//       any: <hex>
//
// A narrow line parser rather than a YAML library: only `name` and
// `resolved_version` of each `artifacts:` item are read, and everything else in
// an item (sha256, origin, owner_id) is skipped.

const ITEM_RE = /^(\s*)- (.*)$/;
const KEY_RE = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$/;

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    if ((first === "'" || first === '"') && value[value.length - 1] === first) return value.slice(1, -1);
  }
  return value;
}

/** Maps each `artifacts:` entry's `name` to its `resolved_version`; entries without one are left out. */
export function readLockedVersions(lockText: string): ReadonlyMap<string, string> {
  const versions = new Map<string, string>();
  let inArtifacts = false;
  // Column of the current item's keys, and what has been read of it so far.
  let keyIndent = -1;
  let name: string | undefined;
  let version: string | undefined;

  const flush = (): void => {
    if (name !== undefined && version !== undefined) versions.set(name, version);
    name = undefined;
    version = undefined;
    keyIndent = -1;
  };

  for (const raw of lockText.split(/\r?\n/)) {
    if (raw.trim() === "") continue;
    if (/^\S/.test(raw) && !raw.startsWith("-")) {
      // A top-level key ends the artifacts list, or starts it.
      flush();
      inArtifacts = /^artifacts:\s*$/.test(raw);
      continue;
    }
    if (!inArtifacts) continue;

    const item = ITEM_RE.exec(raw);
    let indent: number;
    let rest: string;
    if (item && (keyIndent === -1 || item[1].length < keyIndent)) {
      flush();
      indent = item[1].length + 2;
      keyIndent = indent;
      rest = item[2];
    } else {
      indent = raw.length - raw.trimStart().length;
      rest = raw.trimStart();
    }
    // Keys nested deeper than the item's own (sha256's `any:`) are not the item's.
    if (indent !== keyIndent) continue;
    const kv = KEY_RE.exec(rest);
    if (!kv) continue;
    if (kv[1] === "name") name = unquote(kv[2]);
    else if (kv[1] === "resolved_version") version = unquote(kv[2]);
  }
  flush();
  return versions;
}
