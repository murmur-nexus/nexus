// Which transport a manifest declares, read from the text nexus already reads for
// the launch-profile overlay. It decides what `--sealed` means for a launch: nothing
// at all for a capsule whose harness runs on the host.
//
// The same flat-scalar scan lifecycleStatus.ts uses, for the same reason: no YAML
// library, and a manifest shape this cannot read confidently falls back to the
// runtime's own default rather than guessing.

export type InferenceTransport = "http" | "process";

// murmur's default when `inference.transport` is absent.
const DEFAULT_TRANSPORT: InferenceTransport = "http";

/** The `inference.transport` a manifest declares, or murmur's default when it declares none. */
export function readInferenceTransport(manifestText: string): InferenceTransport {
  const lines = manifestText.split("\n");
  const start = lines.findIndex((line) => /^inference:\s*$/.test(line));
  if (start < 0) return DEFAULT_TRANSPORT;

  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    const indent = line.match(/^ */)?.[0].length ?? 0;
    if (indent <= 0) break;
    const match = line.match(/^\s+transport:\s*(.*)$/);
    if (!match) continue;
    const value = match[1].trim().replace(/^["']|["']$/g, "");
    return value === "process" ? "process" : DEFAULT_TRANSPORT;
  }

  return DEFAULT_TRANSPORT;
}
