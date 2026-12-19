import { DirectoryProvider } from "./directory.js";
import { WorkspaceError } from "./errors.js";
import { GitCloneProvider } from "./gitClone.js";
import { GitWorktreeProvider } from "./gitWorktree.js";
import { locatedSpec, readWorkspaceLocations } from "./locations.js";
import type { WorkspaceContext, WorkspaceProvider, WorkspaceProviderSpec } from "./types.js";

const ACCEPTED_TYPES = ["git-worktree", "git-clone", "tmpdir", "none"] as const;

/**
 * The provider a preset's `workspace_provider` names. Each provider reads its own
 * `config`; this only dispatches on `type`. `none` is null: no workspace, and no
 * `--workdir`.
 *
 * A project with a workspace locations file (`WORKSPACE_LOCATIONS_FILE`) has the keys
 * it pins for the spec's type put over `config` first; an unusable file rejects with
 * its `invalid-config` refusal. A project without one is dispatched unchanged.
 */
export async function createWorkspaceProvider(
  given: WorkspaceProviderSpec,
  ctx: WorkspaceContext,
): Promise<WorkspaceProvider | null> {
  const spec = locatedSpec(given, readWorkspaceLocations(ctx.projectDir));
  switch (spec.type) {
    case "git-worktree":
      return GitWorktreeProvider.create(spec.config ?? {}, ctx);
    case "git-clone":
      return GitCloneProvider.create(spec.config ?? {}, ctx);
    case "tmpdir":
      return DirectoryProvider.create(spec.config ?? {}, ctx);
    case "none":
      return null;
    case "object-prefix":
      throw new WorkspaceError("unsupported-kind", "object-prefix has no supplier in this build");
    case "dolt-branch":
      throw new WorkspaceError("unsupported-kind", "dolt-branch has no supplier in Transit 4a (ADR 0017 e)");
    default:
      throw new WorkspaceError(
        "unsupported-kind",
        `workspace provider type ${JSON.stringify(spec.type)} is not known; accepted types: ${ACCEPTED_TYPES.join(", ")}`,
      );
  }
}
