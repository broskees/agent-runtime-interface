// An Antigravity recorder run in a process of its own, for the recorder
// suite's test that the recorder never touches a sign-in file
// (./recorder.suite.ts), which loads a module watching every node:fs call
// first: `node --import <module> record-in-child.ts <options as JSON>`
// records the options' scenarios (the simple one when left out) against the
// fake `agy` on the options' PATH and prints what became of them as JSON.
// The options are recordAntigravity's, less the source.

import { recordAntigravity } from "../../recordings/antigravity/record.ts";
import type { RecordAntigravityOptions } from "../../recordings/antigravity/record.ts";

/** What the test reads back: the outcome, with the error as its name and message. */
export interface ChildRecordOutcome {
  readonly scenario: string;
  readonly workspace: string;
  readonly file?: string;
  readonly error?: { readonly name: string; readonly message: string };
}

const options = JSON.parse(process.argv[2] ?? "{}") as Omit<RecordAntigravityOptions, "source">;
const outcomes = await recordAntigravity({ ...options, scenarios: options.scenarios ?? ["simple"], source: "fake" });
const report: ChildRecordOutcome[] = outcomes.map((outcome) => ({
  scenario: outcome.scenario,
  workspace: outcome.workspace,
  ...(outcome.file === undefined ? {} : { file: outcome.file }),
  ...(outcome.error === undefined ? {} : { error: { name: outcome.error.name, message: outcome.error.message } }),
}));
process.stdout.write(`${JSON.stringify(report)}\n`);
