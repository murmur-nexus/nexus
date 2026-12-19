// Reports which of nexus's lifecycle-dependent features a hand-written
// manifest is missing, by scanning the manifest text nexus already reads for
// the launch-profile overlay. This module only reports — it never rewrites
// the manifest. See manifestTemplate.ts's buildManifestYaml() for the
// `lifecycle:` block nexus writes into every manifest it generates itself,
// and the reasoning behind the keys this scans for.

// The runtime's own defaults when a manifest omits `lifecycle` entirely, or
// omits a key within it.
const DEFAULT_CONVERSATION = "stateless";
const DEFAULT_QUEUE_DEPTH = 1;
const DEFAULT_TASK_ACCEPTANCE = "single";

interface LifecycleFeature {
  readonly key: string;
  readonly description: string;
}

export interface LifecycleStatus {
  readonly conversationThreaded: boolean;
  readonly taskAcceptance: string;
  readonly queueDepth: number;
  readonly missing: readonly LifecycleFeature[];
}

const MEMORY_FEATURE: LifecycleFeature = {
  key: "lifecycle.conversation: threaded",
  description: "memory across turns",
};

const QUEUE_FEATURE: LifecycleFeature = {
  key: "lifecycle.task_acceptance: queue",
  description: "accepting a mid-turn follow-up",
};

// task_acceptance: none refuses every incoming message, not just a mid-turn
// follow-up — a distinct and larger problem from QUEUE_FEATURE.
const NO_TASKS_FEATURE: LifecycleFeature = {
  key: "lifecycle.task_acceptance: none",
  description: "accepting any task at all",
};

// Finds the `lifecycle:` top-level block and reads `conversation`,
// `task_acceptance` and `queue_depth` as flat scalars directly beneath it —
// the same shape buildManifestYaml() emits. Anything the scanner can't
// confidently read (missing block, missing key, unparsable value) is treated
// as the runtime default, since that default is what the capsule will
// actually run under. `launched.taskAcceptance`, when given, is the value the
// capsule was launched with in place of the manifest's own.
export function readLifecycleStatus(manifestText: string, launched: { taskAcceptance?: string } = {}): LifecycleStatus {
  const lines = manifestText.split("\n");

  let conversation = DEFAULT_CONVERSATION;
  let queueDepth = DEFAULT_QUEUE_DEPTH;
  let taskAcceptance = DEFAULT_TASK_ACCEPTANCE;

  const lifecycleLineMatch = lines.findIndex((line) => /^lifecycle:\s*$/.test(line));
  if (lifecycleLineMatch >= 0) {
    let end = lifecycleLineMatch + 1;
    while (end < lines.length) {
      const line = lines[end];
      if (line.trim() === "") {
        end++;
        continue;
      }
      const indent = line.match(/^ */)?.[0].length ?? 0;
      if (indent <= 0) break;
      end++;
    }

    for (let i = lifecycleLineMatch + 1; i < end; i++) {
      const convoMatch = lines[i].match(/^\s+conversation:\s*(.*)$/);
      if (convoMatch) {
        conversation = convoMatch[1].trim();
        continue;
      }
      const taskAcceptanceMatch = lines[i].match(/^\s+task_acceptance:\s*(.*)$/);
      if (taskAcceptanceMatch) {
        taskAcceptance = taskAcceptanceMatch[1].trim();
        continue;
      }
      const depthMatch = lines[i].match(/^\s+queue_depth:\s*(.*)$/);
      if (depthMatch) {
        const parsed = Number(depthMatch[1].trim());
        queueDepth = Number.isFinite(parsed) ? parsed : DEFAULT_QUEUE_DEPTH;
      }
    }
  }

  if (launched.taskAcceptance !== undefined) taskAcceptance = launched.taskAcceptance;
  const conversationThreaded = conversation === "threaded";

  const missing: LifecycleFeature[] = [];
  if (!conversationThreaded) missing.push(MEMORY_FEATURE);
  if (taskAcceptance === "none") {
    missing.push(NO_TASKS_FEATURE);
  } else if (taskAcceptance !== "queue") {
    missing.push(QUEUE_FEATURE);
  }

  return { conversationThreaded, taskAcceptance, queueDepth, missing };
}

interface LifecycleWarning {
  readonly title: string;
  readonly detail: string;
}

// Builds one showWarning()-shaped title/detail pair per missing feature, in
// the order readLifecycleStatus() reports them.
export function buildLifecycleWarnings(status: LifecycleStatus): readonly LifecycleWarning[] {
  return status.missing.map((feature) => {
    if (feature === MEMORY_FEATURE) {
      return {
        title: "Manifest is missing memory across turns",
        detail:
          "manifest does not set lifecycle.conversation: threaded — under murmur's stateless default, every task starts empty instead of continuing the conversation",
      };
    }
    if (feature === NO_TASKS_FEATURE) {
      return {
        title: "Manifest does not accept tasks",
        detail: `manifest's lifecycle.task_acceptance is "none" — the capsule accepts no task at all, so nothing sent from here will run (set lifecycle.task_acceptance to queue to accept tasks)`,
      };
    }
    return {
      title: "Manifest is missing mid-turn follow-ups",
      detail: `manifest's lifecycle.task_acceptance is "${status.taskAcceptance}" — a mid-turn follow-up sent while a task is running will be refused instead of queued (set lifecycle.task_acceptance to queue)`,
    };
  });
}

// The note to append to a queue-full refusal when this session's manifest is
// the reason a mid-turn send was refused, rather than an unrelated capsule
// condition. Returns undefined when task_acceptance already allows a queued
// send, so a refusal for some other reason is never mis-blamed on the
// manifest.
export function queueRefusalManifestNote(status: LifecycleStatus): string | undefined {
  if (status.taskAcceptance === "queue") return undefined;
  return `manifest's lifecycle.task_acceptance is "${status.taskAcceptance}", so the capsule cannot hold a message sent while a task is still running — set lifecycle.task_acceptance to queue to allow it`;
}
