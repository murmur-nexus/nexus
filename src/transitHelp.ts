// The Transit lines of the top-level `nexus --help`. Imports nothing, so src/index.ts stays
// cheap to load; `nexus transit --help` (src/transit/usage.ts) holds the full reference.

/** One line per command, usage and description on the same line, as the slash and skills lines are. */
export const TRANSIT_HELP_LINES = [
  "    $ nexus transit --help      Every Transit board command",
  "    $ nexus transit preset install <source> [--project <dir>] [--set <name>=<value>]...   Install a preset package into a project's .nexus/transit/",
  "    $ nexus transit prove <preset> [--set <name>=<value>]...   Run a preset's canary cards on a throwaway board and report what they exercised",
  "    $ nexus transit board backup <dir> [--move]   Write a board, its history and its cards' work to one folder",
  "    $ nexus transit board restore <dir>   Put a board backup back in a project folder that has no board",
].join("\n");
