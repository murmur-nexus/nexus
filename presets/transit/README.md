# Transit presets

Ready-made boards for `nexus transit`. Each folder holds a board's stages, the capsules that run
them and their briefings.

| Preset | What it does |
|---|---|
| [`research`](research/) | Answers a question: gathers sources, writes a synthesis, has it judged, and publishes it once a person approves |
| [`runtime-rust-sdlc`](runtime-rust-sdlc/README.md) | Takes a change to a Rust command line project from request to merged code, checking the result at every step |

Install one into a project:

```
nexus transit preset install <folder of the preset> --project <project>
```

The npm package does not include these presets; clone this repository to get them.

The installed files are yours to edit. To install, run and commit a board step by step, see
[How to put a shipped preset on a board](../../docs/content/how-to/shipped-presets.md). For every
setting, see [Transit preset](../../docs/content/reference/preset.md).
