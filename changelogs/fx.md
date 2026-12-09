# Changelog: fx driver

## Unreleased

- A `run` call of fx's `subagent` tool is a subagent under the call, with
  the task as its prompt and the call's outcome as its own: the reply (cut
  where fx clipped it, marked "…"), fx's error, or still `running` when the
  result is `pending`. A `message` call stays a tool call. Declares
  `subagents: { supported: true, lifecycle: true }`.
- Added the fx driver (`ari/drivers/fx`, `ari/meta/fx`): the fx agent as an
  ACP agent, `fx acp`.
- As an ACP flavor, it takes the base driver's resume and fork changes: a
  resume replaces only a session the agent reports missing, a resume of a
  held thread applies or refuses its settings, a history resume is
  `unsupported`, and a fork into another directory is asked of the agent
  (`forkAcrossDirectories` defaults to `true`). See the `acp` changelog.
- fx's model option depends on its provider option (`dependsOn: ["provider"]`)
  on every option list fx sends.
- Tested range `>=0.0.13 <0.0.18` (fx 0.0.13 to 0.0.17), with an
  `untested_version` advisory above it.
- Runs the `fx` the user installed and never downloads, installs or updates
  one. An `fx` older than the minimum, 0.0.13 (the lower bound of the tested
  range), is refused: `status()` is `unavailable` with `driver_unavailable`
  and `openSession` rejects with it before any agent starts, naming the
  version found, its path, the minimum and the update step, `fx upgrade`.
  Above the tested range an `fx` still runs, with an `untested_version`
  advisory.
- `fx` gets the host's environment and the instance's `environment`,
  credentials included, minus only the host's `envPolicy.stripAmbient`.
- A policy without a mode leaves fx's own; the thread reports it, mapped.
- fx's modes are its permission modes: `ask` (`approval_required`), `auto`
  or fx 0.0.13's `code` (`auto`) and `full-access` (`full_access`, fx 0.0.14
  and later). A host's mode sets the matching one before the next prompt,
  also mid-thread, and is set when a session opens even when fx reports it
  already, because fx 0.0.13 enforces its saved default until a client sets
  one. A mode fx lacks is refused with `unsupported`. An earlier build never
  set fx's mode. `approval_required`, `auto` and `full_access` are declared
  from the session's start, and follow fx's own modes once a thread shows
  them.
