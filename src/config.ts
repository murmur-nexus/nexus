import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APPROVAL_ASK_HINT, APPROVAL_SETTING_KEY, APPROVAL_SETTING_LABEL, APPROVAL_SKIP_HINT } from "./triggers/words.js";

/**
 * How a turn's working steps are laid out in the transcript.
 *
 * - `wrap` folds the whole turn into one line above the answer. The shortest
 *   account of a turn: what it concluded, and a way in to how.
 * - `linear` keeps what the model said between steps and folds each run of
 *   commands where it happened. Longer, and it preserves the shape of the turn —
 *   worth having when the reasoning is the interesting part.
 */
export type ThinkingLayout = "wrap" | "linear";

/**
 * Whether the transcript carries the bracketed asides that name the setting
 * behind what is on screen — `[Thinking layout ➜ /config]` and its like. Useful
 * until they are known, then just repetition.
 */
type HelperRemarks = "on" | "off";

/**
 * Whether one harness's skill folders are offered under `/`. Claude Code's are on
 * by default; the rest are off until switched on, since a folder a person never
 * meant nexus to read should not start answering to a name.
 */
type SkillSourceSetting = "on" | "off";

/**
 * Whether a trigger a capsule asks for waits for a person's approval in a contained
 * session. A trigger's check runs on the host outside the capsule, so `ask` is the safe
 * choice. An unconfined session never asks, whatever this says: the capsule already runs
 * as you and could approve its own request.
 */
type TriggerApprovalSetting = "ask" | "skip";

export interface NexusConfig {
  readonly thinkingLayout: ThinkingLayout;
  readonly helperRemarks: HelperRemarks;
  readonly claudeSkills: SkillSourceSetting;
  readonly agentsSkills: SkillSourceSetting;
  readonly codexSkills: SkillSourceSetting;
  readonly piSkills: SkillSourceSetting;
  readonly triggerApproval: TriggerApprovalSetting;
}

export const DEFAULT_CONFIG: NexusConfig = {
  thinkingLayout: "wrap",
  helperRemarks: "on",
  claudeSkills: "on",
  agentsSkills: "off",
  codexSkills: "off",
  piSkills: "off",
  triggerApproval: "ask",
};

/**
 * Settings as `/config` presents them. Declared rather than hardcoded into the
 * overlay so adding one is a matter of describing it, not of editing a screen.
 */
interface ConfigOption {
  readonly value: string;
  readonly label: string;
  readonly hint: string;
}

interface ConfigSetting {
  readonly key: keyof NexusConfig;
  readonly label: string;
  readonly options: readonly ConfigOption[];
}

export const CONFIG_SETTINGS: readonly ConfigSetting[] = [
  {
    key: "thinkingLayout",
    label: "Thinking layout",
    options: [
      { value: "wrap", label: "wrap", hint: "the whole turn folds into one line above the answer" },
      { value: "linear", label: "linear", hint: "narration stays, each run of commands folds where it happened" },
    ],
  },
  {
    key: "helperRemarks",
    label: "Helper remarks",
    options: [
      { value: "on", label: "on", hint: "bracketed asides name the setting behind what you are looking at" },
      { value: "off", label: "off", hint: "no asides — the transcript carries only what the turn produced" },
    ],
  },
  {
    key: "claudeSkills",
    label: "Claude Code skills",
    options: [
      { value: "on", label: "on", hint: "/ offers .claude/skills and .claude/commands, in the project and in ~" },
      { value: "off", label: "off", hint: "Claude Code skills and commands are not offered under /" },
    ],
  },
  {
    key: "agentsSkills",
    label: ".agents skills",
    options: [
      { value: "on", label: "on", hint: "/ offers .agents/skills, in the project and in ~" },
      { value: "off", label: "off", hint: ".agents skills are not offered under /" },
    ],
  },
  {
    key: "codexSkills",
    label: "Codex skills",
    options: [
      { value: "on", label: "on", hint: "/ offers $CODEX_HOME/skills (~/.codex/skills when unset)" },
      { value: "off", label: "off", hint: "Codex skills are not offered under /" },
    ],
  },
  {
    key: "piSkills",
    label: "pi skills",
    options: [
      { value: "on", label: "on", hint: "/ offers .pi/skills and .pi/prompts, and ~/.pi/agent/skills and prompts" },
      { value: "off", label: "off", hint: "pi skills and prompts are not offered under /" },
    ],
  },
  {
    key: APPROVAL_SETTING_KEY,
    label: APPROVAL_SETTING_LABEL,
    options: [
      { value: "ask", label: "ask", hint: APPROVAL_ASK_HINT },
      { value: "skip", label: "skip", hint: APPROVAL_SKIP_HINT },
    ],
  },
];

// Under the user's murmur directory rather than the project's: this is how one
// developer likes to read a transcript, not something a checkout should carry.
function configPath(home: string = os.homedir()): string {
  return path.join(home, ".murmur", "nexus-config.json");
}

/**
 * Reads the saved config, falling back to defaults for anything missing or
 * unreadable. A corrupt or hand-edited file is never a reason not to start.
 */
export function loadConfig(file: string = configPath()): NexusConfig {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<NexusConfig>;
    return {
      thinkingLayout: valueOf("thinkingLayout", parsed.thinkingLayout) as ThinkingLayout,
      helperRemarks: valueOf("helperRemarks", parsed.helperRemarks) as HelperRemarks,
      claudeSkills: valueOf("claudeSkills", parsed.claudeSkills) as SkillSourceSetting,
      agentsSkills: valueOf("agentsSkills", parsed.agentsSkills) as SkillSourceSetting,
      codexSkills: valueOf("codexSkills", parsed.codexSkills) as SkillSourceSetting,
      piSkills: valueOf("piSkills", parsed.piSkills) as SkillSourceSetting,
      triggerApproval: valueOf(APPROVAL_SETTING_KEY, parsed.triggerApproval) as TriggerApprovalSetting,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

/** The saved value if it is one this build knows, else the default. */
function valueOf(key: keyof NexusConfig, value: unknown): string {
  const setting = CONFIG_SETTINGS.find((s) => s.key === key);
  const known = setting?.options.some((o) => o.value === value);
  return known ? (value as string) : (DEFAULT_CONFIG[key]);
}

/** Writes the config, reporting failure rather than throwing into the UI. */
export function saveConfig(config: NexusConfig, file: string = configPath()): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}
