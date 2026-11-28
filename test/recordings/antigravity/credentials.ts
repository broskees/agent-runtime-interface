// Where the Antigravity CLI keeps a Google sign-in in a profile's file, for
// the tests that check where `agy` kept it. The recorder itself never reads,
// writes or names this file (./record.ts). docs/recordings.md, "How
// Antigravity finds the sign-in", gives the sources.
//
// `agy` 1.5.x keeps the sign-in in the OS keyring (Secret Service on Linux,
// service `gemini`, account `antigravity`), and in the file
// `antigravity-oauth-token` in its app data directory when the keyring is
// bypassed or unreachable, or when AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set,
// as the driver sets it. The app data directory is
// `<gemini dir>/<app data dir>`: `<profile>/antigravity-acp` for the driver's
// `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp`.

import * as path from "node:path";

/** The file `agy` keeps a Google sign-in in when it does not use the keyring. */
export const ANTIGRAVITY_SIGN_IN_FILE = "antigravity-oauth-token";

/** The app data directory the driver gives `agy acp` (`--app-data-dir antigravity-acp`). */
export const DRIVER_APP_DATA_DIRECTORY = "antigravity-acp";

/** Where `agy acp` of the driver's instance profile keeps its sign-in: `<profile>/antigravity-acp/antigravity-oauth-token`. */
export function profileSignInFile(profile: string): string {
  return path.join(profile, DRIVER_APP_DATA_DIRECTORY, ANTIGRAVITY_SIGN_IN_FILE);
}
