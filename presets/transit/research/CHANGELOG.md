# Changelog

## 0.1.0

- **The first version with a number.** `research` is a preset package: `package.yaml` names it, and
  `nexus transit preset install research --project <project>` places it.
- **Every model stage binds a roster** (ADR 0022). Gather, Synthesize and Edit each bind a folder under
  `rosters/` whose `roster.yaml` has one `source:` member, the lead, pointing at the capsule under
  `capsules/`. Their model and effort stay the capsules' own.
- **It needs mur 0.18.0 and nexus 0.6.0** (`requires`). mur 0.18.0 is the first that runs a roster's lead in
  the card's work folder and conversation, and reads a `source:` member.
- **A capsule folder holds no `murmur.lock`.** mur runs a `source:` member only with one, so before a live
  run, run `mur install` in each of `capsules/research-agent`, `capsules/writer-agent` and
  `capsules/editor-agent`. `nexus transit prove research` starts no model and needs none.
- **Upgrading:** a project that copied the old preset by hand installs this one with
  `nexus transit preset install research --project <project>`, or copies `rosters/` and the new
  `preset.yaml`.
