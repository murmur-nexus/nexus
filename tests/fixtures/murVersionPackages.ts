// What real `mur version --json` printed on 2026-11-05, trimmed to three `commands` entries.
// WITHOUT_PROCESS: mur 0.9.0, commit 017f7b51 (~/.cargo/bin/mur, WIT level 3), which serves no
// murmur:process. WITH_PROCESS: murmur commit f9d4a1f8 (a build of murmur card 8d81a8b2, WIT
// level 4), which lists it.

export const MUR_VERSION_WITHOUT_PROCESS = `{
  "mur_version": "0.9.0",
  "commit": "017f7b51a95f8d1c454968226ccc039a7208bb34",
  "wit_level": 3,
  "packages": [
    {
      "package": "murmur:artifact-manager",
      "version": "0.1.0"
    },
    {
      "package": "murmur:capsule",
      "version": "0.1.0"
    },
    {
      "package": "murmur:conversation",
      "version": "0.2.0"
    },
    {
      "package": "murmur:driver",
      "version": "0.4.0"
    },
    {
      "package": "murmur:hook",
      "version": "0.9.0"
    },
    {
      "package": "murmur:host",
      "version": "0.1.0"
    },
    {
      "package": "murmur:message",
      "version": "0.1.0"
    },
    {
      "package": "murmur:runtime",
      "version": "0.4.0"
    },
    {
      "package": "murmur:runtime-guest",
      "version": "0.1.0"
    },
    {
      "package": "murmur:shell",
      "version": "0.1.0"
    },
    {
      "package": "murmur:stream",
      "version": "0.1.0"
    },
    {
      "package": "murmur:task",
      "version": "0.1.0"
    },
    {
      "package": "murmur:task-io",
      "version": "0.1.0"
    },
    {
      "package": "murmur:tool",
      "version": "0.2.0"
    },
    {
      "package": "murmur:tool-registry",
      "version": "0.2.0"
    }
  ],
  "commands": {
    "control show --json": 1,
    "conversation ls --json": 1,
    "conversation show --json": 1
  }
}
`;

export const MUR_VERSION_WITH_PROCESS = `{
  "mur_version": "0.10.0-dev",
  "commit": "f9d4a1f89ecfaa63dcdc50c0fd4ae55377686816",
  "wit_level": 4,
  "packages": [
    {
      "package": "murmur:artifact-manager",
      "version": "0.1.0"
    },
    {
      "package": "murmur:capsule",
      "version": "0.1.0"
    },
    {
      "package": "murmur:conversation",
      "version": "0.2.0"
    },
    {
      "package": "murmur:driver",
      "version": "0.4.0"
    },
    {
      "package": "murmur:hook",
      "version": "0.9.0"
    },
    {
      "package": "murmur:host",
      "version": "0.1.0"
    },
    {
      "package": "murmur:message",
      "version": "0.1.0"
    },
    {
      "package": "murmur:process",
      "version": "0.1.0"
    },
    {
      "package": "murmur:runtime",
      "version": "0.4.0"
    },
    {
      "package": "murmur:runtime-guest",
      "version": "0.1.0"
    },
    {
      "package": "murmur:shell",
      "version": "0.1.0"
    },
    {
      "package": "murmur:stream",
      "version": "0.1.0"
    },
    {
      "package": "murmur:task",
      "version": "0.1.0"
    },
    {
      "package": "murmur:task-io",
      "version": "0.1.0"
    },
    {
      "package": "murmur:tool",
      "version": "0.2.0"
    },
    {
      "package": "murmur:tool-registry",
      "version": "0.2.0"
    }
  ],
  "commands": {
    "control show --json": 1,
    "conversation ls --json": 1,
    "conversation show --json": 1
  }
}
`;
