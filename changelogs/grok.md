# Changelog: grok driver

## Unreleased

- Added the grok driver (`ari/drivers/grok`, `ari/meta/grok`): Grok Build's
  CLI as an ACP agent, `grok agent stdio`.
- As an ACP flavor, it takes the base driver's resume and fork changes: a
  resume replaces only a session the agent reports missing, a resume of a
  held thread applies or refuses its settings, a history resume is
  `unsupported`, and a fork into another directory is asked of the agent
  (`forkAcrossDirectories` defaults to `true`). See the `acp` changelog.
- Probes run `grok --version` with the updater off. Tested range
  `>=1.0.70 <1.1.0`.
- `grok` gets the environment the host gives it, inherited `XAI_` variables
  included; only the host's `envPolicy.stripAmbient` keeps a variable out.
  The CLI manifest no longer scrubs `XAI_`.
- Runs the `grok` the user installed and never downloads, installs or updates
  one. A `grok` older than the minimum, 1.0.70 (the lower bound of the tested
  range), is refused: `status()` is `unavailable` with `driver_unavailable`
  and `openSession` rejects with it before any agent starts, naming the
  version found, its path, the minimum and the update step, `grok update`.
  Above the tested range a `grok` still runs, with an `untested_version`
  advisory.
- Grok follows the user's own permission mode: the launch names no
  `--permission-mode`. An earlier build launched
  `grok --permission-mode default agent stdio`, so the user's mode never
  applied and every thread ran in Grok's `default`.
- Grok's six permission modes (`default`, `acceptEdits`, `auto`, `dontAsk`,
  `bypassPermissions`, `plan`, from `grok --help`) map as the Claude driver
  maps Claude Code's. When Grok offers them over ACP, a host's mode sets
  the matching one before the next prompt, also mid-thread, and a thread
  without a mode reports Grok's, mapped. Whether Grok offers them over ACP
  is not confirmed: a mode list naming none of them, such as reasoning
  efforts, is neither set nor reported, and a host's mode is then enforced
  at the client boundary only. A thread without a mode then reports no mode.
