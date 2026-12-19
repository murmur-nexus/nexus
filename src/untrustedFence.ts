// Spelling copied from crates/capsule-runtime/src/fence.rs (murmur card 8b3e94d1) —
// check there first if these ever need to change.
export const FENCE_OPEN_PREFIX = "<untrusted-content source=";
export const FENCE_CLOSE = "</untrusted-content>";

/** Strip the capsule-runtime's untrusted-content fence, if present, leaving the
 *  wrapped content (including any `!MURMUR-NEUTRALISED!` rewrites) untouched.
 *  Anything that isn't fenced in exactly this shape passes through unchanged.
 *  A fence that hasn't closed yet (a truncated/streaming payload) still has
 *  its opener stripped once the `>\n` boundary has arrived; if even that
 *  boundary hasn't arrived, the text is returned unchanged since there is
 *  nothing safe to cut yet. */
export function stripUntrustedFence(text: string): string {
  if (!text.startsWith(FENCE_OPEN_PREFIX)) return text;
  const openEnd = text.indexOf(">\n", FENCE_OPEN_PREFIX.length);
  if (openEnd === -1) return text;
  const contentStart = openEnd + 2;

  if (text.endsWith(FENCE_CLOSE)) {
    const closeStart = text.length - FENCE_CLOSE.length;
    if (text[closeStart - 1] !== "\n" || closeStart - 1 < contentStart) return text;
    return text.slice(contentStart, closeStart - 1);
  }

  return text.slice(contentStart);
}

/** Strip an artifact frame's content fence using the frame's own
 *  `fence_source` field rather than sniffing the bytes — `null` means the
 *  frame says it is unfenced and the bytes are trusted as-is even if they
 *  happen to start with the fence's literal marker; a string means the
 *  frame says it is fenced and the existing boundary-slicing strip runs;
 *  `undefined` means the field itself is absent (a runtime old enough to
 *  predate this frame shape), and falls back to marker-sniffing.
 *
 *  One exception to trusting `null`: under `transport: process` the runtime
 *  reports every tool artifact as `fence_source: null`, yet its tool dispatch
 *  fenced the result all the same — the bridge calls that same dispatch. So
 *  when `toolName` is given, a `null` frame whose content opens with exactly
 *  the fence dispatch writes for that tool (`source=tool:<toolName>`) is
 *  stripped. Any other opener, and any `null` frame with no tool name, is still
 *  left as it came. */
export function stripArtifactFence(
  content: string,
  fenceSource: string | null | undefined,
  toolName?: string,
): string {
  if (fenceSource === null) {
    const dispatchFence = toolName !== undefined ? `${FENCE_OPEN_PREFIX}tool:${toolName}>\n` : undefined;
    return dispatchFence !== undefined && content.startsWith(dispatchFence) ? stripUntrustedFence(content) : content;
  }
  return stripUntrustedFence(content);
}
