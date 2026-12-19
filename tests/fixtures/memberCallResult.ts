// A `call-member` result exactly as the model gets it and the artifact frame's
// `content` carries it: the JSON fenced under `tool:call-member`, then the runtime's
// note on its own line after the closing marker.
//
// Source: murmur v0.8.0 `crates/capsule-runtime/src/runtime.rs` test
// `a_started_call_note_follows_the_fence` (`format!("{}\n{}", wrap_untrusted(...),
// started_note(...))`), the note texts from `member_call.rs` `started_note`,
// `busy_note` and `no_answer_note`, and
// `docs/content/reference/runtime-provided-tools.md#call-member-result`.

export const CALL_MEMBER_FENCE_SOURCE = "tool:call-member";

const NOTES: Record<string, (member: string, callId: string) => string> = {
  started: (member, callId) =>
    `[call-member] ${member} is now working on call ${callId}. Its answer is not in this result ` +
    "and no tool fetches it: the runtime adds it to this conversation after you end your turn. " +
    "Unless you still have work to hand to a different member, end your turn now by replying " +
    `without calling a tool. Calling ${member} again before its answer arrives is refused.`,
  busy: (member, callId) =>
    `[call-member] ${member} is busy with other work and has not taken call ${callId} yet. The ` +
    `runtime keeps offering it the task for up to 600s and adds ${member}'s answer, or word ` +
    "that it stayed busy, to this conversation after you end your turn. Unless you still have " +
    "work to hand to a different member, end your turn now by replying without calling a " +
    `tool. Calling ${member} again before then is refused.`,
  failed: (member, callId) => noAnswer(member, callId, "failed"),
  rejected: (member, callId) => noAnswer(member, callId, "rejected"),
};

function noAnswer(member: string, callId: string, status: string): string {
  return (
    `[call-member] Call ${callId} to ${member} ended ${status}, with no answer from ${member}. Do not ` +
    `present an answer of your own as ${member}'s.`
  );
}

/** The wire bytes of a `call-member` result with `status`, note line included. */
export function notedMemberCallResult(
  status: "started" | "busy" | "failed" | "rejected",
  member = "worker",
  callId = "mcl_1",
): string {
  const body = JSON.stringify({ call_id: callId, member, status, task_id: "tsk_w1" });
  return `<untrusted-content source=${CALL_MEMBER_FENCE_SOURCE}>\n${body}\n</untrusted-content>\n${NOTES[status](member, callId)}`;
}
