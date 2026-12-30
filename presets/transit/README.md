# Transit presets

Ready-made boards for `nexus transit`. Each folder holds a board's stages, the rosters and capsules
that run them, and their briefings. Every stage that runs a model binds a roster folder under
`rosters/`, whose `roster.yaml` names its members.

| Preset | What it does |
|---|---|
| [`research`](research/) | Answers a question: gathers sources, writes a synthesis, has it judged, and publishes it once a person approves |
| [`preset-runtime-rust-sdlc`](preset-runtime-rust-sdlc/README.md) | Takes a change to a Rust command line project from request to merged code, checking the result at every step. It was `runtime-rust-sdlc` before 0.27.0; its CHANGELOG says how a project moves |

`<preset>.proving/` beside a preset holds the canary cards `nexus transit prove` runs, and is not part
of the preset.

Install one into a project:

```
nexus transit preset install <folder or name of the preset> --project <project>
```

The npm package does not include these presets; clone this repository to get them.

The installed files are yours to edit. To install, run and commit a board step by step, see
[How to put a shipped preset on a board](../../docs/content/how-to/shipped-presets.md). For every
setting, see [Transit preset](../../docs/content/reference/preset.md).
