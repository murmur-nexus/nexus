# ADR 0019 — The Board Tool

**Status:** Accepted
**Date:** 2026-11-07
**Amended:** 2026-11-10 (card dea3857e): the relay is published as `murmur/tool-transit-board-relay` (decision 3, Consequences); the earlier name, `tool-transit`, was never published.
**Amended:** 2026-12-14: the `skip` verb and the grant's `confirm` list named below were removed from nexus (commits eba9622 and 7489fcc), and ADR 0021 is archived; the decision stands.
**Builds on:** ADR 0010 (the board service), ADR 0012 (domain events). Card e1d8aa46.
**Repository name:** this ADR says `default-artifacts` where it was written. The repository is `murmur-nexus/murmur-artifacts` from mur 0.14.0; the ADR is left as written.

## Context

An operator capsule, one that watches a board and repairs what it can, could act on a board only by
running `nexus transit …` through its shell. Its manifest then said only that it could run `nexus`.
It did not say which commands the capsule may run, on which board, or which stages it must leave to
a person. Its writes were recorded as the person whose `nexus` it ran, so nobody could tell its
repairs from that person's. A planning stage that splits work into cards had the same problem: to
add one card it needed the whole CLI.

Three murmur v0.10.0 facts bound the design:

- `capabilities.shell.allow` is one list for the whole capsule. Every WASM tool in it can run every
  program the list names, and so can the model's own shell calls (`concepts/tools.md`). A tool that
  ran `nexus` through `murmur:process` would give the model raw `nexus` too.
- An artifact entry's `config:` block reaches that artifact alone, as `MURMUR_ARTIFACT_CONFIG`
  (compact JSON). It is read only from the operator's manifest, never from the artifact's bundled
  one. An entry with no `config:` key gets no variable (`reference/manifest.md#artifact-config`).
- A `gateway:` block on a tool's entry gives that tool `MURMUR_GATEWAY_ENDPOINT`
  (`http://127.0.0.1:9` plus the endpoint's path). The runtime sends the tool's own requests to
  `gateway.endpoint` with the header from the artifact's `upstream_auth`, filled from
  `gateway.api_key: ${NAME}`. A request from any other artifact carries no key.
  `http://127.0.0.1:<port>` is an accepted endpoint. A `401` from a gateway that is not the
  driver's goes back to the artifact as the response (`reference/manifest.md#artifact-gateway`,
  `#gateway-endpoint-validation`). Every tool also gets `MURMUR_CAPSULE_NAME` and
  `MURMUR_SESSION_ID`, a session id being `ses_` and 32 lowercase hex digits
  (`reference/default-artifacts.md#driver-environment`).

## Decision

1. **Transit owns the verbs, the grant, the enforcement and the record.** `nexus transit serve`
   serves one board's tool on `127.0.0.1:<port>`. A call is `POST /v1/call` with a bearer key and an
   envelope (`envelope: 1`, `capsule`, `session`, `config`, `input`), and it is answered with one
   JSON document. Each verb is one existing `nexus transit` command, run in-process with its own
   checks and its own `--json` form where it has one. The tool adds nothing a person's command
   cannot do. It adds the grant check, the protected-stage rule, and the capsule's name on the
   record. The verbs are in `src/transit/boardTool/verbs.ts`, and the docs' CLI reference lists them.

2. **The grant is the tool entry's `config:` block.** It holds `board` (the project directory),
   `verbs` (verb names, or the groups `read`, `act` and `author`) and, optionally, `protect`
   (stages). The manifest is the audit record of what the capsule may do, so the grant lives there
   and nowhere else. A verb that is not granted is refused with one line and writes nothing. `help`
   is always allowed and lists only the verbs the capsule holds. A grant may also list verbs under
   confirm, which wait for a person: see [ADR 0021](../archive/adr/0021-board-tool-verbs-that-wait-for-a-person.md).

3. **The relay is thin and lives in default-artifacts as `murmur/tool-transit-board-relay`.** It sends the
   model's input, its own `MURMUR_ARTIFACT_CONFIG`, `MURMUR_CAPSULE_NAME` and `MURMUR_SESSION_ID`
   to `MURMUR_GATEWAY_ENDPOINT` + `/v1/call`, and returns the answer. Its tool result is the answer
   body, its status passes when `ok` is true, and its `state_effect` comes from `effect`. It knows
   the envelope and not the verbs, so a new verb needs a nexus release and no relay release. The
   runtime learns nothing about boards.

4. **Not `murmur:process`.** A tool that ran `nexus` itself would need `nexus` in
   `capabilities.shell.allow`, which is one list for the whole capsule. The model could then run
   `nexus transit mv …` from its shell with no grant, under the person's name. A board tool is worth
   having only if it holds where a shell does not.

5. **Not a WASM artifact built here.** nexus is a TypeScript repository. It has no WASM toolchain,
   no artifact signing and no registry release path, and default-artifacts has all three. The
   relay holds no board logic, so it can be built there and left alone.

6. **The key is the gateway's, never the relay's.** `serve` keeps a 32-byte key, as 64 hex digits,
   in `tool.key` beside the machine file (`~/.nexus/transit/tool.key`, or beside
   `$NEXUS_TRANSIT_MACHINE_FILE`). It is written 0600 and reused on restart. The key is not in the
   project, so no capsule given the project or one of its clones can read it. A person puts it in
   mur's global credentials, and the tool's entry names it as
   `gateway: { endpoint: http://127.0.0.1:<port>, api_key: ${NEXUS_TRANSIT_TOOL_KEY} }`. Only the
   relay's own requests carry the key. A model that also has a shell can reach `serve`'s port, but
   without the key it gets `401`. It cannot call with a grant its manifest does not state.

7. **Every write is recorded under the capsule's name, with its reason.** Each command the tool
   runs acts as `capsule <name> session <ses_id> via nexus transit <command>`. That actor is on its
   events, its commits (`history`) and `nexus transit log`. A write verb with no `reason` is
   refused. The reason is stored as the events' `actor_reason` and as the commit's `Reason:` line.
   The answer to a write lists the log entries it made (`logged`).

8. **Reads and refusals write nothing.** Logging a read would add a commit to the board's history
   on every look. That works against principle 2 of this card group, that operating the board is
   what the log holds. It would also break this card's control: a refused call leaves the content
   file's commits and events unchanged. `serve` prints one line per call on its own stdout for the person running
   it, and that is the only trace of a read or a refusal.

9. **Protected stages hold for moves.** Under `protect`, `mv`, `skip`, `add` (into its stage) and
   an `event` that would confirm a card's wait refuse to take a card into a protected stage, or
   forward out of or past one. Backward moves, and moves among the stages before one, are allowed.
   The check runs inside the command, after it has read the card and the preset and before it
   writes. A protected stage that the preset does not have is `bad-grant`. A person's own commands
   carry no protected stages and behave as before. One exception: `add` may create a card in the
   preset's first stage even when that stage is protected, because a new card there has passed
   nothing; moving it forward out of that stage stays refused.

## Consequences

- An operator capsule's manifest states its authority verb by verb. A planning stage given
  `[ls, show, add, dep]` can split work into cards and cannot move one.
- `nexus transit log --actor capsule` lists everything capsules did, each with its reason.
- The board tool runs with no terminal. A command that would ask a person stays refused: a backward
  move past a stage with `reverse_unattended: false` is refused, exactly as for a script.
- Amended by ab12ad13: the `reverse_unattended: false` refusal applies only when the move runs a reverse script; a backward move out of a stage with none goes through the board tool.
- **Open risk:** the path from a capsule's gateway to a port on the host's loopback has not been run
  live. The operator-capsule card f8d82632 runs it first, through `murmur/tool-transit-board-relay`, and
  records whether the runtime forwards a tool's gateway requests to `http://127.0.0.1:<port>` as
  the docs say.
