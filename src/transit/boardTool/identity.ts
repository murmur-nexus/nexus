// Who a board tool call is: the capsule and session a call names, and the actor
// string its writes carry. Dependency-free, so `status`'s path (the needs list
// reads card-created actors) can use it without loading the board tool.

export const CAPSULE_NAME = /^[A-Za-z0-9][A-Za-z0-9._/@-]{0,127}$/;
export const SESSION_ID = /^ses_[0-9a-f]{32}$/;

/** Who a board tool call acts as: `capsule <capsule> session <session> via nexus transit <command>`. */
export function boardToolActor(capsule: string, session: string, command: string): string {
  return `capsule ${capsule} session ${session} via nexus transit ${command}`;
}

/** Matches an actor {@link boardToolActor} wrote. */
export const BOARD_TOOL_ACTOR = new RegExp(`^capsule \\S+ session ${SESSION_ID.source.slice(1, -1)} via nexus transit `);
