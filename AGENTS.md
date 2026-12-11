# Working in this repository

## Rule one: reach each harness only the way its vendor allows

ARI drives coding agents that other companies build and sell. It talks to
each harness only through a method the vendor's terms allow: the vendor's
official SDK, or the [Agent Client Protocol](https://agentclientprotocol.com)
(ACP). This rule comes before every other rule, test and feature here.

Never:

- call an undocumented or private endpoint or API of a harness or its vendor;
- reverse-engineer a protocol, or depend on behaviour learned only from a
  binary, its logs or its network traffic;
- read or write a harness's private files (settings, transcripts, session
  stores, caches, auth or credential stores) when an SDK or ACP method exists
  for the job;
- handle, copy, store or reuse a user's subscription credentials or tokens
  outside the vendor's own client. The user signs in through the vendor's own
  flow, and the token stays inside the vendor's client.

When in doubt, stop and ask Joe before you write the code.

Every driver's doc, `docs/drivers/<name>.md`, names the sanctioned interface
the driver uses and links the vendor's page that allows it. A new driver, or
a change of interface, updates that doc in the same change.

`pnpm run check:rules` enforces a small part of this rule. Its rule
`drivers-no-harness-files` fails when code under `src/drivers/` calls
`homedir()`, reads `HOME`, `USERPROFILE` or an XDG or Windows user directory
variable, or names a harness's home directory or credential file (for example
`~/.claude`, `.codex/` or `auth.json`). Passing it does not prove a driver
keeps rule one.

Open questions that wait for Joe's ruling. Do not extend these patterns:

- The live recorders under `test/recordings/` copy the user's Claude, Codex
  and OpenCode sign-ins into a scratch home and write refreshed tokens back.
- The Codex driver accepts ChatGPT tokens handed over from another machine
  (`auth.transferProfile`, `chatgptAuthTokens`).
- The Claude driver runs the Agent SDK on the user's claude.ai sign-in.
- The Antigravity driver's `profile: "instance"` sets
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`, which Google does not document.

## Repository rules

- `scripts/check-rules.ts` (`pnpm run check:rules`) holds eight rules: no
  runtime dependencies, no host product names, browser-safe entries, no
  static imports of optional peers, built-file imports, drivers never reach
  the approval reviewer, Effect only in `ari/effect`, and
  `drivers-no-harness-files`. The comment at the top of the file defines
  each one.
- `docs/conformance.md` describes the conformance kit: 15 scenarios that each
  driver passes against a fake that speaks its vendor's real protocol.
- `docs/recordings.md` describes native recordings: a person records the real
  agent with their own sign-in, and the gate replays the recording with no
  credentials.

## Local checks

- Run pnpm through corepack at the version CI pins:
  `corepack pnpm@12.16.1 <command>`.
- On macOS, run `export TMPDIR=$(realpath $TMPDIR)` first. Without it the
  fake Claude SDK refuses to write transcripts under `/var`, and
  `test/drivers/claude/launch-context.test.ts` and conformance scenario 12
  fail.
- Run `pnpm run build` before `pnpm test`. Without `dist/`, the package,
  consumer, readme and wire tests fail.
- `pnpm run gate` runs every CI step. `pnpm test` alone takes about 40
  minutes, and `test/drivers/acp-drivers.test.ts` about 15 of them.
- Some tests fail on macOS on a clean `origin/main` too:
  `test/recordings/flock.test.ts` (macOS has no `flock`), many Codex
  recorder and sign-in-lock tests, conformance scenario 12 for in-process
  drivers, and conformance timeouts under load. Before you call a failure
  yours, run the same file on a clean `origin/main` worktree and compare
  failing test names.
- `test:binary` and the client tests build for `linux-x64`; CI runs them on
  Ubuntu.
