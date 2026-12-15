# Changelog: antigravity driver

## Unreleased

- Over ACP v2, a `command` permission subject that names a call the driver
  reads as `agy`'s `run_command` now gives the host no command: the driver
  reads that call alone, and under `full_access` the request reaches the
  host with `fullAccessOverride: "provider_check"`. Before, the subject's
  command and directory reached the host as sent, a directory with a NUL
  byte included. `agy` 1.5 speaks v1, so its requests are unchanged.
- A host now gets the command `agy` asks to run. `agy`'s shell tool,
  `run_command`, asks permission with the command in `rawInput.CommandLine`
  and the directory, when it names one, in `rawInput.Cwd`; through 0.3.3 the
  request reached the host with no `command`, and a host that needs one
  refused without asking. The request's `command` is now `[CommandLine]` and
  its `cwd` is `Cwd`, else the thread's directory, both exactly as sent.
  One rule covers every frame of the call id and the request. An MCP mark on
  any of them, with no `CommandLine`, is an MCP tool and keeps ACP's
  `rawInput.command`. Otherwise `run_command` named anywhere makes it
  `agy`'s call, and `rawInput.command` is never read; it gets a command only
  when the request names `run_command` and `execute`, every frame agrees,
  and none carries the MCP mark. A missing, blank or
  malformed `CommandLine`, a `command` beside it, a `Cwd` that is not an
  absolute path, or a NUL byte in either also gives no command; the title
  and `toolSummary` never become one. Other tools keep ACP's
  `rawInput.command`. See "Command permissions" in
  `docs/drivers/antigravity.md`.

- A host's HTTP MCP server reaches `agy` again. `agy` 1.5.x answers a v1
  `initialize` with no `mcpCapabilities`, which ACP reads as stdio only, so
  0.3.2 refused the server and the chat never started; `agy` takes HTTP
  servers all the same. With no `mcpCapabilities` in a v1 answer, the driver
  now declares `mcp.acceptsHostServers: ["stdio", "http"]`. An `agy` that
  sends `mcpCapabilities` is taken at its word, and SSE and ACP v2 gain
  nothing. See "HTTP MCP servers" in `docs/drivers/antigravity.md`.

- Each subagent a completed `invoke_subagent` call launched, and each worker
  a `swarm` `add` call added, is a subagent under the call, with its role
  or worker name and its prompt. `agy` runs them detached and sends nothing
  more of them, so each record settles when its launch call completes,
  `completed` with the summary "Launched; Antigravity runs it in the
  background and doesn't report when it ends."; `rawOutput.conversation_id`
  becomes a lone worker's native id. Declares
  `subagents: { supported: true, lifecycle: false }`.

- Its v1 `initialize` still does not advertise `subagents`, which the ACP
  base driver now advertises: the live `agy` 1.5.17 recordings pin the
  handshake. See "Subagents" in `docs/drivers/antigravity.md`.
- As for the `acp` driver: `forkAcrossDirectories` now defaults to `true`, so a
  fork into another directory asks `agy`; a resume replaces a session only when
  `agy` reports it missing; and resuming a thread the session already holds
  applies the new config and policy, or refuses naming what cannot change.
- Added the antigravity driver (`ari/drivers/antigravity`,
  `ari/meta/antigravity`): the Antigravity CLI as an ACP agent, `agy acp`.
- The config's `profile` chooses whose Antigravity profile `agy` uses.
  `user`, the default, also for a config that names no `profile`: `agy acp`
  with nothing added, so an instance uses the user's own sign-in, settings
  and conversations, and every such instance shares the user's one Google
  account. `instance`: a profile directory private to the instance,
  `agy acp --gemini-dir <stateDir>/profile --app-data-dir antigravity-acp`
  with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, as every instance had in earlier
  builds; the two go together because `agy` 1.5.x keeps one OS keyring entry
  across profiles. `create()` refuses any other value. An instance from an
  earlier build that should keep its own profile, with its sign-in and
  conversations in `<stateDir>/profile`, needs `profile: "instance"`.
- Fixed-choice prompts; `rollbackThread` refused before anything is touched.
- `agy` gets the environment the host gives it, Google credentials included;
  only the host's `envPolicy.stripAmbient` keeps a variable out. A session
  starts under any policy: the `env_policy_incomplete` refusal and
  `ANTIGRAVITY_STRIPPED_VARIABLES` of an earlier build are gone, and so are the
  CLI manifest's `envScrubPrefixes`.
- Runs the `agy` the user installed (`command`, by default `agy` on `PATH`)
  and never downloads, installs or updates one. The managed install an earlier
  build offered (`installation: "managed"`, `releaseManifestUrl`, `version`,
  `maintenance.install` and `maintenance.update`) is gone: a config that still
  names one of those settings is refused by `create()` with a `validation`
  error that says ARI no longer installs `agy` and how to install it.
- An `agy` older than the minimum, 1.5.0 (the lower bound of the tested
  range), is refused: `status()` is `unavailable` with `driver_unavailable`
  and `openSession` rejects with it before any agent starts, naming the
  version found, its path, the minimum and the update step, `agy update`.
  Above the tested range an `agy` still runs, with an `untested_version`
  advisory.
- Fixed: instances shared one Google sign-in. `agy` 1.5.x keeps the sign-in
  in the OS keyring's one entry (service `gemini`, account `antigravity`)
  whatever the profile, and reads neither `AGY_ACP_FORCE_FILE_STORAGE` nor
  `GEMINI_HOME`, which the driver set. The driver now sets
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` instead, with `profile: "instance"`,
  so `agy` keeps each such instance's sign-in in its own
  `<stateDir>/profile/antigravity-acp/antigravity-oauth-token` and leaves the
  keyring alone. Only those instances without a working profile credential
  need to sign in with
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --login --gemini-dir <stateDir>/profile --app-data-dir antigravity-acp`.
  With `profile: "user"` an instance is signed in when the user's own `agy`
  is; `agy acp --login` signs that in.
- The CLI's self-updater is off (`AGY_CLI_DISABLE_AUTO_UPDATE=true`) for the
  version command, `agy --version`, only, so a status check never updates
  the binary it checks. Sessions no longer get the switch, in either profile;
  an earlier build gave it to them too.
- A policy without a mode leaves `agy`'s mode alone. The thread's
  `effectiveMode` maps `agy`'s `mode` option, as its recorded descriptions
  say: `default` to `approval_required`, `accept-edits` to
  `auto_accept_edits`, `auto` to `auto`, `plan` to the plan interaction.
- A host's mode puts `agy` in the matching mode through its `mode` option
  before the next prompt, also mid-thread, including the plan interaction.
  `approval_required` sends nothing to an `agy` in `default`, so the live
  recordings replay unchanged. `agy` has no mode that acts without asking:
  `full_access` holds `agy` in `default` and the driver answers each
  permission request with the narrowest accepting option, and a thread can
  switch into and out of it. `read_only` is refused with `unsupported`.
- `agy`'s modes, and `full_access` at the client boundary, are declared from
  the session's start, so a host that checks capabilities can start the
  first thread in any of them.
- The live recorder runs `agy acp` against its own profile, kept across runs
  and signed in once through `agy acp --login`, and never reads, copies or
  locks a sign-in token. An earlier recorder copied the user's sign-in into
  a temporary profile and wrote refreshed tokens back.
