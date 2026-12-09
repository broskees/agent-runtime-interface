# Changelog: grok driver

## Unreleased

- Subagents: a child session nests under its `spawn_subagent` call, linked by
  the child's `_meta.taskCallId` or the call's `subagent_id`, from
  `subagent_spawned` to `subagent_finished` (`_x.ai/session_notification`).
  Checked against a live Grok 2.0.9 run.

- Added the grok driver (`ari/drivers/grok`, `ari/meta/grok`): Grok Build's
  CLI as an ACP agent, `grok agent stdio`, with its permission mode on the
  command line.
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
- The session's first thread decides Grok's launch, as the public client
  xAI built for Grok launches it: no mode, `grok agent stdio`, so the user's
  own Grok config applies and the thread reports no mode;
  `approval_required`, `grok --permission-mode default agent stdio`;
  `auto`, `grok --permission-mode auto agent stdio`, whose permission
  requests (its classifier's refusals) always reach the host; `full_access`,
  `grok agent --always-approve stdio`. `auto_accept_edits`, `read_only` and
  the plan interaction are refused with `unsupported`. An earlier build
  always launched `grok --permission-mode default agent stdio`, so the
  user's mode never applied and every thread reported `approval_required`.
- The mode is fixed for the session's Grok process: a later thread, resume,
  fork or turn naming another mode is refused, naming the session's;
  `switchInSession` is false. Grok's ACP session modes, which carry its
  reasoning effort, play no part in permissions. The three modes are
  declared from the session's start.
