// The "Example config" YAML block of murmur-artifacts hooks/hook-command-guard/README.md,
// verbatim, as of murmur-artifacts commit fd88ecf (#89, on main after release v0.35.0; also
// unchanged at a2a9e36). src/commandGuard.ts declares its config: as the guard's rules; the
// tests compare what nexus writes with the config parsed from this block.
export const COMMAND_GUARD_README_EXAMPLE = String.raw`artifacts:
  - name: murmur/hook-command-guard
    version: 0.1.0
    runtime: hook
    config:
      on_unclear: deny
      deny_programs: [mkfs, "mkfs.*", mke2fs, wipefs]
      rules:
        - name: recursive-force-delete
          program: rm
          all_flags: [[-r, -R, --recursive], [-f, --force]]
          reason: "rm -rf deletes without asking. Delete the files you mean by name, or ask the operator."
        - name: delete-system-path
          program: rm
          any_flag: [[-r, -R, --recursive]]
          path_is: ["/", "~", /bin, /boot, /etc, /home, /lib, /opt, /usr, /var]
          reason: "A recursive delete of the root, the home folder or a system folder."
        - name: force-push
          program: git
          subcommand: push
          any_flag: [[-f, --force], --force-with-lease, --force-if-includes, --mirror]
          reason: "A force push rewrites the remote's history. Push without force, or ask the operator."
        - name: force-push-refspec
          program: git
          subcommand: push
          any_arg: ['^\+']
          reason: "A refspec starting with + force-pushes that branch."
        - name: push-to-main
          program: git
          subcommand: push
          any_arg: ['^\+?([^:]*:)?(refs/heads/)?(main|master)$']
          reason: "Pushing to main or master is the operator's step. Push a feature branch instead."
        - name: cargo-publish
          program: [cargo, rustup]   # a direct cargo call resolves to rustup on a rustup host
          subcommand: publish
          unless: [[--dry-run, -n]]
          reason: "Publishing a crate cannot be undone. Run cargo publish --dry-run instead."
        - name: dd-to-device
          program: dd
          any_arg: ['^of=/dev/(sd|hd|vd|xvd|nvme|mmcblk|disk|md|dm-|loop|mapper/)']
          reason: "dd onto a device overwrites the disk."
      patterns:
        - pattern: '(curl|wget)\b[^|;&\n]*\|\s*(sudo\s+(-\S+\s+)*)?(env\s+)?(ba|da|z|k)?sh\b'
          reason: "A download piped into a shell runs code nobody has read. Download it, read it, then run it."
`;
