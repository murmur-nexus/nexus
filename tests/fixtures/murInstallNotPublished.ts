// What `mur install murmur/hook-command-guard` printed (exit 1) on 2026-11-03, when no
// murmur-artifacts release carried the hook: mur 0.9.0-dev 78148aba, run in a folder
// holding only `name: probe`. The error line, then a `hint:` line that is no cause.
export const MUR_INSTALL_NOT_PUBLISHED =
  "error[E-REG-001]: could not resolve murmur/hook-command-guard: the index of github:murmur-nexus/murmur-artifacts (release v0.35.0) lists no murmur/hook-command-guard\n" +
  "  hint: check the name: it must be one the scope's index lists exactly\n";
