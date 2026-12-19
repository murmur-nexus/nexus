import path from "node:path";

/** `<projectDir>/.nexus/transit/cards`, the folder card files are authored in (spec §5.4). */
export function cardsDir(projectDir: string): string {
  return path.join(projectDir, ".nexus", "transit", "cards");
}
