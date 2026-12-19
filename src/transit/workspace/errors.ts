export type WorkspaceErrorReason =
  | "invalid-request"
  | "invalid-config"
  | "inside-checkout"
  | "unsupported-kind"
  | "foreign"
  | "not-provisioned"
  | "config-mismatch"
  | "untrusted"
  | "snapshot-gone"
  | "provider-failed"
  /** A `git-clone` with `fetch: true` could not fetch its start point from origin; nothing was made, and a later try may work. */
  | "fetch-failed";

export class WorkspaceError extends Error {
  readonly reason: WorkspaceErrorReason;
  /** The workspace, root or file the refusal is about, when there is one. */
  readonly path: string | null;
  /** For `snapshot-gone`: why the saved state cannot be put back, as the message's parenthesis says it; else null. */
  readonly detail: string | null;

  constructor(
    reason: WorkspaceErrorReason,
    message: string,
    path: string | null = null,
    options?: { cause?: unknown; detail?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "WorkspaceError";
    this.reason = reason;
    this.path = path;
    this.detail = options?.detail ?? null;
  }
}

export function foreignMessage(workspacePath: string): string {
  return `${workspacePath} holds something this provider did not create; it will not adopt, change or remove it`;
}

/** reset of a workspace that is `absent` or `missing`. */
export function notProvisioned(path: string, cardId: string, missing: boolean): WorkspaceError {
  const why = missing ? "its directory is missing; provision it again first" : "it has not been provisioned";
  return new WorkspaceError("not-provisioned", `workspace ${path} for card ${cardId} cannot be reset: ${why}`, path);
}
