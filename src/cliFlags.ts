// Flags nexus once took and now refuses outright, checked against the raw argv
// before meow parses it, so a refused flag stops the run before anything starts. Also
// the words nexus answers on its own, and what it says when it cannot open its window.

import { COMMAND_WORD } from "./triggers/words.js";

const REGISTRY_REFUSAL =
  "nexus: --registry is gone: mur resolves each artifact from its scope's source, the owner's murmur-artifacts repository, for a scope registry.scopes.allow in ~/.murmur/config.yaml lists";

/** The refusal to print for a flag nexus no longer accepts, or undefined when `argv` has none. */
export function refusedFlagMessage(argv: readonly string[]): string | undefined {
  for (const arg of argv) {
    if (arg === "--") return undefined;
    if (arg === "--registry" || arg.startsWith("--registry=") || arg === "-r") {
      return REGISTRY_REFUSAL;
    }
  }
  return undefined;
}

/** The words after `nexus` that name a command of their own; anything else positional is refused. */
export const TOP_LEVEL_WORDS = ["transit", "slash", "skills", "attach", COMMAND_WORD] as const;

export type TopLevelWord = (typeof TOP_LEVEL_WORDS)[number];

/** The top-level word `word` names, or null when it names none. */
export function topLevelWord(word: string | undefined): TopLevelWord | null {
  return (TOP_LEVEL_WORDS as readonly (string | undefined)[]).includes(word) ? (word as TopLevelWord) : null;
}

/**
 * Whether nexus may draw and read keys: both stdin and stdout are terminals. Every
 * place that chooses between a printed answer and a screen asks this, so a pipe on
 * either end gets the printed answer.
 */
export function hasTerminal(stdin: { isTTY?: boolean }, stdout: { isTTY?: boolean }): boolean {
  return stdin.isTTY === true && stdout.isTTY === true;
}

/** What `nexus <word>` says for a word that names no command. */
export function unknownCommandMessage(word: string): string {
  return `nexus: unknown command ${JSON.stringify(word)}`;
}

/** What `nexus` says when it would open its window with no terminal to draw in or read from. */
export const NO_TERMINAL_MESSAGE = "nexus: the nexus window needs a terminal, and stdin or stdout is not one; nothing was started";
