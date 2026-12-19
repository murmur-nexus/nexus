import fs from "node:fs";
import path from "node:path";

// Resolution order:
//   - "explicit": an explicit --manifest path is used verbatim, with no
//     existence check and no seeding.
//   - "existing": <workingRoot>/murmur.yaml already exists and is used as-is.
//   - "missing": neither applies. The caller decides what happens next: nexus
//     opens the wizard, which writes the manifest, and refuses to start at all
//     without a terminal. This function reads no terminal state, so it stays a
//     pure, synchronous, no-I/O-beyond-existsSync lookup that's trivial to unit test.
type ManifestResolution =
  | { kind: "explicit"; path: string }
  | { kind: "existing"; path: string }
  | { kind: "missing"; path: string };

export function resolveManifest(explicitPath: string | undefined, workingRoot: string): ManifestResolution {
  if (explicitPath) return { kind: "explicit", path: explicitPath };

  const manifestPath = path.join(workingRoot, "murmur.yaml");
  if (fs.existsSync(manifestPath)) {
    return { kind: "existing", path: manifestPath };
  }
  return { kind: "missing", path: manifestPath };
}
