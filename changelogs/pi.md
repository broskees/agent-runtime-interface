# Changelog: `ari/drivers/pi`

## Unreleased

- `plugins: false` starts Pi without the extensions its user installed.
- `workspace.snapshot` lists the commands of Pi's `get_commands`.
- `subagentExtension` (off by default) shows the results of Pi's example
  subagent extension as subagents under its `subagent` call, with their
  messages as their own items, live and in `readSnapshot`. Only the
  extension's own `details` shape decodes. With it, `subagents.supported`
  and `subagents.lifecycle` are `true`.
First version of the Pi driver, tested against `@earendil-works/pi-coding-agent`
1.6.0 (`pi` `>=1.6.0 <2.0.0`).

- Runs the user's own `pi` in RPC mode (`pi --mode rpc`), found through the
  host's `process.resolveExecutable`, one process per thread, with session
  files under the instance's state directory.
- Runs the `pi` the user installed and never downloads, installs or updates
  one. A `pi` older than the minimum, 1.6.0 (the lower bound of the tested
  range), is refused: `status()` is `unavailable` with `driver_unavailable`
  and `openSession` rejects with it before any Pi process starts in RPC mode,
  naming the version found, its path, the minimum and the update step, `pi
  update`. Above the tested range a `pi` still runs, with an
  `untested_version` advisory.
- Loads the ARI bridge extension into every Pi process: tool calls gated by
  the ARI runtime mode (`read_only`, `approval_required`,
  `auto_accept_edits`, `full_access`), Pi's working directory reported back,
  and the `/ari-mcp`, `/ari-rewind`, `/ari-context` and `/ari-persist`
  commands.
- Threads: create, resume (`--session`, in the directory the session file
  records, with `session.replaced` when Pi cannot resume), read snapshot,
  fork at latest or from a turn (`pi --fork`, also into another directory),
  roll back (persisted in the session file), compact, unload, release. A
  thread without messages comes back as itself after unload or release: the
  bridge writes Pi's header before the process stops, and every restart
  checks Pi's session id.
- Resumes only session files really inside the instance's state directory
  (symbolic links followed), so host instructions are never written into a
  session the user's own pi keeps. A resume by session id finds the file
  itself and gives Pi the path, so it works from any directory without Pi's
  fork question.
- A resume with `purpose: "history"` of a thread the session does not hold
  live is `unsupported`: Pi opens a session file only to run it. An earlier
  build started `pi` on the file as an interactive resume does.
- A resume replaces only a missing session file. When the file is there and
  pi fails to open it, the error goes to the caller; an earlier build
  started a fresh session for any error.
- `persistSession: false` runs `pi --no-session`: Pi writes no session file,
  and the thread has no `handle`. It cannot be forked, unloaded, released or
  restarted, and says so with `invalid_state` (`no_session_file`). An
  earlier build ignored the flag and saved the thread to disk.
- A resume of a thread with a live process applies its config, starts pi
  again on the session file for a new launch, and refuses another runtime
  mode with `unsupported`. An earlier build reported success and changed
  nothing.
- `pi` is looked up with the instance's environment, as Pi's version check
  and processes already ran: an instance `PATH` picks the `pi` the instance
  runs. An earlier build looked it up on the host's `PATH`.
- Turns: start, steer (with `prompt_required` when Pi queued the steer after
  the run ended), interrupt; settlement only on `agent_settled` or process
  exit.
- Requests: the bridge's approvals with native option ids; other extensions'
  `select`, `confirm`, `input` and `editor` dialogs as questions.
- Host instructions through the system prompt (`--append-system-prompt`, and
  per run through the bridge); host MCP servers registered under the host's
  names.
- Sign-in: a stored API key (`configured`), or Pi's own `pi auth check`
  for the ambient account; runtime auth poison per scope.
- Every `pi` process, the version and sign-in checks included, gets the
  instance's environment, credential variables included, minus only the
  host's `envPolicy.stripAmbient`. `PI_CREDENTIAL_VARIABLES` and the CLI
  manifest's `envScrubPrefixes` are gone.
- `ari/meta/pi`: label, icon, config schema and form hints.
- A policy without a mode gives the bridge `mode: null`, and it gates no
  tool. Pi has no mode of its own to report, so the thread's
  `effectiveMode` has none.
- `hostTools.mcpServerFor` is optional. A host without it, or one that
  answers `unsupported`, is skipped (`unsupported` adds an `info`
  diagnostic, not a `warn`), and Pi gets only the launch MCP servers.
