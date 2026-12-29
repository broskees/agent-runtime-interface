# Changelog: `ari/drivers/codex`

## Unreleased

- With `plugins` set, a session no longer loads a plugin the config leaves out
  when `plugin/installed` does not list it: its marketplace is broken, gone or
  no longer offers it. The driver now also reads `config.toml`'s plugins with
  `config/read`.

## 0.3.7

- `plugins.list` gives the plugins installed in Codex, and the config's
  `plugins` names the only ones sessions load.

## 0.3.6

- `workspace.snapshot` lists `/review` and the skills Codex finds.
- A turn that starts with `/review` starts Codex's reviewer. One that starts
  with a skill's name sends that skill. Other text stays a prompt.

## 0.3.5

- `autoApproveTools: true` sets `default_tools_approval_mode` to `approve`
  on that launch server alone. ARI does not answer elicitations for it.
- After an unload and resume with a changed launch, forks and reloads use
  the current servers and launch instructions instead of the original ones.
- The driver copies launch inputs and refuses a changed launch if Codex
  still holds the old runtime after unsubscribe. Release the idle session
  and retry the resume rather than assuming a tool grant was revoked.

## 0.1.0 (unreleased)

First version of the Codex driver.

- Runs `codex app-server` through the host's process service and speaks the
  app-server JSON-RPC protocol with a client generated from the protocol's
  JSON Schema, vendored at Codex tag `rust-v0.172.0` (commit
  `3d86e43b075adeba2193ec5c22ac92f55afd82e6`). Tested against Codex CLI
  `>=0.172.0 <0.173.0`; a newer `codex` gets an `untested_version` advisory.
- Runs the `codex` the user installed and never downloads, installs or updates
  one. A `codex` older than the minimum, 0.172.0 (the lower bound of the
  tested range), is refused: `status()` is `unavailable` with
  `driver_unavailable` and `openSession` rejects with it before any app-server
  starts, naming the version found, its path and the minimum. Update using
  your installation method, not a self-update command the old CLI might lack.
  Above the tested range a `codex` still runs, with an
  `untested_version` advisory.
- Threads: create, resume (with `session.replaced` when the thread is missing
  or held by another process; the replacement keeps that resume's launch
  context), snapshot, fork from a turn or into another directory, roll back,
  compact, inject history, unload, release. A thread runs in `createThread`'s
  `cwd`. New and forked threads get the host's tools through
  `launch.mcpServers` (forks get their source's); the host's per-thread
  server from `hostTools.mcpServerFor` is passed on resume. Codex offers no
  clean way to add it before a new thread's first turn; the driver docs say
  why.
- A resume with `purpose: "history"` reads the thread with `thread/read`
  and loads nothing: no `thread/resume`, no MCP server, no policy, no
  replacement. The thread stays `unloaded`; `readSnapshot` reads its turns.
  An earlier build opened the thread for writing as an interactive resume
  does.
- `nativeSessions.list` passes every `x:codex.<field>` to `thread/list` as
  `<field>` and lets Codex validate it, so `x:codex.sectionId`,
  `x:codex.attachedToThreadId`, `x:codex.includeAttachedThreads` and
  `x:codex.originators` work. `x:codex.cwd` and `x:codex.cursor` stay
  refused, and so does a list of more than 100 thread ids. An earlier build
  refused any filter it did not list.
- `policy.native.permissions`, a named permissions profile, reaches Codex on
  start, resume, fork and turn. It wins over the sandbox the mode sets,
  which is then not sent; an earlier build dropped it.
- Runtime modes: the approvals reviewer is named on every start, resume, fork
  and per-turn policy, so `auto` (`auto_review`) and the other modes (`user`)
  reach Codex on every path.
- Turns: start, steer with `expectedTurnId` (`prompt_required` after the turn
  ended), interrupt (returns once Codex answered, after the turn aborted);
  settlement only on `turn/completed` or process exit; goal runs with
  `provider_initiated` turns Codex starts itself and the shared `ari.goal`
  extension, whose `get` still lists a finished run's turns; a host
  `turn/start` that Codex adds to its own goal turn returns
  `accepted: "steered"`.
- Requests: command, file-change and permission approvals with
  decision-derived native option ids, live structured questions, MCP
  elicitations, async questions as `message`-mode requests that survive a
  restart, dynamic tool calls through the host.
- Background terminals, subagent stop, MCP apps, feedback upload, limits and
  reset credits, native session listing with `x:codex.*` filters, the model
  catalog.
- Sign-in: ambient account via `codex login status`; managed profiles with an
  API key or ChatGPT tokens handed over through `auth.transferProfile`
  (format `codex.chatgpt_auth_tokens`); browser sign-in through the host's
  callbacks; device code.
- Every `codex` process gets the instance's environment, credentials such as
  `OPENAI_API_KEY` included, minus only the host's `envPolicy.stripAmbient`.
  `CODEX_CREDENTIAL_VARIABLES` and the CLI manifest's `envScrubPrefixes` are
  gone.
- Extensions: `ari.goal`, `codex.goal`, `codex.review`, `codex.readState`,
  `codex.memory`, each version `1`.
- A policy without a mode sends no `approvalPolicy`, `sandbox` or
  `approvalsReviewer`, so Codex applies the user's config, or on a resume the
  thread's saved settings. The thread's `effectiveMode` maps the settings
  Codex reports (start, resume and fork answers, `thread/settings/updated`)
  back to an ARI mode, or keeps Codex's words, `<approval
  policy>/<sandbox>[/<reviewer>]`.
- A resume without a policy records no mode; an earlier build recorded
  `approval_required` and sent its settings on a later fork and on the reload
  after a release or a restart.
- A resume of a loaded thread sends its policy's approval settings and a new
  model with `thread/settings/update`, and refuses another launch
  (`invalid_state` `thread_loaded`) or directory (`cwd_changed`); an earlier
  build returned the loaded thread unchanged.
- `hostTools.mcpServerFor` is optional. A host without it, or one that
  answers `unsupported`, is skipped (`unsupported` adds an `info`
  diagnostic), and a resume passes only the launch MCP servers; any other
  error from the host is a `warn` diagnostic. The resume loads the thread
  either way; an earlier build failed it on any error.
