// A call murmur/hook-command-guard refused, as the SDK parsed it off the A2A stream.
// Captured live for card f766968f (Step 0) on 2026-11-03: transport: process
// (murmur/driver-claude-code 0.9.0, the Claude Code harness), mur 0.9.0-dev commit 78148aba,
// hook local/hook-command-guard 0.1.0 built from murmur-artifacts a2a9e36 with the README's
// example config. The harness reports a result for the refused call, so the runtime emits a
// tool_call artifact: unfenced (fence_source null), is_error true, and the runtime's own denial
// text as content, with no harness wrapper. On transport: http no artifact is sent at all.
// Only the tool call id was shortened.

/** The TaskToolCallStartedEvent that preceded the refusal, as captured. */
export const HOOK_REFUSAL_STARTED = {
  "type": "TaskToolCallStartedEvent",
  "toolCallId": "toolu_016pNU6f",
  "toolName": "bash"
} as const;

/** The refused call's TaskArtifactUpdateEvent artifact, as captured (the parsed fields, without `raw`). */
export const HOOK_REFUSAL_ARTIFACT = {
  "tool_name": "bash",
  "content": "Refused by policy hook 'hook-command-guard': rules[0] (recursive-force-delete): rm -rf deletes without asking. Delete the files you mean by name, or ask the operator.; matched `rm -rf ./scratch`\n\nThis call did not run. Retrying it unchanged will be refused again.",
  "fence_source": null,
  "tool_call_id": "toolu_016pNU6f",
  "is_error": true,
  "duration_ms": 44,
  "exit_code": null,
  "truncated": false
};

/** The reason the hook gave, as the runtime quoted it. */
export const HOOK_REFUSAL_REASON =
  "rules[0] (recursive-force-delete): rm -rf deletes without asking. Delete the files you mean by name, or ask the operator.; matched `rm -rf ./scratch`";
