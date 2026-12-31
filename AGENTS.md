# Working in this repository

## Rule one: reach each harness only the way its vendor allows

ARI drives coding agents that other companies build and sell. The test for
each way ARI reaches a harness is one question: do the vendor's own terms
allow it? The common answers are the vendor's official SDK and the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP). A protocol
the vendor documents for outside clients counts too, such as Codex
`app-server`, Pi's RPC mode, OpenCode's HTTP API and the Muse Session
Protocol (MSP). This rule comes before every other rule, test and feature
here.

Vendors' terms differ, so read the current terms of the vendor in question
and do what they allow. For example, OpenAI documents a sign-in mode for host
apps that already own the user's ChatGPT tokens, but Anthropic forbids third
parties to collect, store or intermediate Claude.ai credentials. What one
vendor allows proves nothing about another.

Never call a private or undocumented endpoint of a harness or its vendor, and
never read or write a harness's private files (settings, transcripts, session
stores, caches, auth or credential stores), when an SDK, ACP or another
documented method exists for the job.

When a case is unclear, read the vendor's terms and what the interface is
meant for, then decide. Record the quote and its URL in the driver's doc. Ask
Joe only when the terms truly conflict.

T3 Code (https://github.com/pingdotgg/t3code) is a reference
implementation. It drives many of the same harnesses, and its public code
shows how each vendor's interface is used in practice. It does not settle
what a vendor allows; the vendor's terms do.

Every driver's doc, `docs/drivers/<name>.md`, names the interface the driver
uses and links the vendor's page that allows it. A new driver, or a change of
interface, updates that doc in the same change.

`pnpm run check:rules` enforces a small part of this rule. Its rule
`drivers-no-harness-files` fails when code under `src/drivers/` calls
`homedir()`, reads `HOME`, `USERPROFILE` or an XDG or Windows user directory
variable, or names a harness's home directory or credential file (for example
`~/.claude`, `.codex/` or `auth.json`). Passing it does not prove a driver
keeps rule one.

Rulings (2026-12-11). Joe ruled that any interface the vendor's terms allow
is fine, and each case below was checked against that vendor's own terms:

- **Claude.** The driver is allowed as it is. Its "Sign in with Claude"
  method only tells the user to run `claude auth login`, Anthropic's own
  flow, and its limits come from the SDK: its usage call and its
  `rate_limit_event` messages.
  Anthropic allows "an end user … signing in to the unmodified Claude Code
  binary with their own Claude subscription, including where a platform
  hosts Claude Code". It forbids third parties to "collect, store, or
  intermediate Claude.ai credentials or session tokens", and a product that
  runs Claude Code "may not remove, disable, or restrict any authentication
  method built into it"
  (https://code.claude.com/docs/en/legal-and-compliance).
- **Recorders.** The live recorders under `test/recordings/` are scripts a
  person runs by hand, with their own sign-in, to record fixtures. CI replays
  the fixtures with no credentials. That is the person's own use of their
  own unmodified client, which is allowed; for Claude Code, the Anthropic
  page above says so.
- **Codex.** `auth.transferProfile` and the sign-in redirect relay are
  allowed. OpenAI's app-server docs list three ChatGPT sign-in modes:
  `chatgpt` (the browser flow, whose redirect the relay hands to Codex's own
  login listener), `chatgptDeviceCode`, and `chatgptAuthTokens`,
  "experimental and intended for host apps that already own the user's
  ChatGPT auth lifecycle"
  (https://learn.chatgpt.com/docs/app-server#authentication-modes).
- **Antigravity.** `profile: "instance"` may set
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`. Undocumented is not the same as
  forbidden. The variable only tells the user's own unmodified `agy` to keep
  its own token in a file under the instance's folder, and ARI never reads
  that file. T3 Code uses the same `--gemini-dir` and `--app-data-dir`
  profile flags. Without the variable, every profile shares one keyring
  sign-in. Google documents `agy acp` for ACP clients
  (https://antigravity.google/docs/cli/acp/).
- **Bundling.** The standalone `ari-driver` may bundle the Claude Agent SDK
  and the Cursor SDK. Both are SDKs made to be built into other programs.
  Anthropic's terms cover the Agent SDK "when you use it to power products
  and services that you make available to your own customers and end users"
  (https://code.claude.com/docs/en/agent-sdk/overview#license-and-terms).
  The Cursor SDK "lets you call Grok Build's agent from your own code"
  (https://docs.grok.com/build/agents-window/sdk/typescript).
  `THIRD-PARTY-NOTICES.md` ships beside the binaries.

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
