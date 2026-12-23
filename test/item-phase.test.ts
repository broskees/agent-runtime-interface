// An assistant message's optional `phase` (spec/v1/item.schema.json,
// AssistantPhase) is an additive field of version 1: the normative schema and
// the generated validators accept it on Item and ItemPatch, accept a value
// they do not know (open enum) and `null` in a patch, and still accept every
// payload without it. The host reducer keeps a phase across patches that omit
// it, clears it on `null`, keeps an unknown value as it came, and never adds
// one. The example events spec/v1/README.md documents for hosts are the Codex
// driver's exact output for a live Codex recording.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import * as ari from "../src/index.ts";
import type { AriEvent, Item, ItemPatch } from "../src/index.ts";
import { reduceEvents } from "../src/host/reducer.ts";
import { envelope, EVENT_BODY_EXAMPLES } from "./fixtures/event-examples.ts";
import { replayCodex } from "./recordings/codex/replay.ts";
import { createSpecAjv, defId, REPO_ROOT } from "./helpers/spec.ts";

const native = { id: "msg_1", strength: "strong" } as const;
const opened: Item = { id: "item-1", kind: "assistant_message", native, status: "running", text: "", phase: "commentary" };

function upsert(item: ItemPatch, seq: number): AriEvent {
  return envelope({ type: "item.upsert", item }, seq);
}

test("the schema and the generated validators accept phase on Item and ItemPatch, any string value, null only in a patch, and payloads without it", () => {
  const ajv = createSpecAjv();
  const checks: Array<[string, ari.Validator<unknown>, (value: unknown) => boolean]> = [
    ["Item", ari.ItemSchema, ajv.getSchema(defId("item.schema.json", "Item"))! as (value: unknown) => boolean],
    ["ItemPatch", ari.ItemPatchSchema, ajv.getSchema(defId("item.schema.json", "ItemPatch"))! as (value: unknown) => boolean],
    ["AriEvent", ari.AriEventSchema, ajv.getSchema(defId("events.schema.json", "AriEvent"))! as (value: unknown) => boolean],
  ];
  const cases: Array<{ label: string; item: unknown; itemValid: boolean; patchValid: boolean }> = [
    ...["commentary", "partial_answer", "final_answer"].map((phase) => ({ label: phase, item: { ...opened, phase }, itemValid: true, patchValid: true })),
    { label: "a value from a newer producer", item: { ...opened, phase: "x_newer_phase" }, itemValid: true, patchValid: true },
    { label: "no phase (an older payload)", item: { id: "item-1", kind: "assistant_message", native, status: "completed", text: "Old." }, itemValid: true, patchValid: true },
    { label: "null", item: { ...opened, phase: null }, itemValid: false, patchValid: true },
    { label: "a number", item: { ...opened, phase: 42 }, itemValid: false, patchValid: false },
  ];
  for (const each of cases) {
    for (const [name, generated, normative] of checks) {
      const value = name === "AriEvent" ? envelope({ type: "item.upsert", item: each.item }) : each.item;
      const expected = name === "Item" ? each.itemValid : each.patchValid;
      assert.equal(normative(value), expected, `${name}, ${each.label}: the normative schema`);
      assert.equal(generated.is(value), expected, `${name}, ${each.label}: the generated validator`);
    }
  }
  assert.ok(ari.AssistantPhaseSchema.is("x_newer_phase"), "the phase set is open");
  for (const example of EVENT_BODY_EXAMPLES) assert.ok(ari.AriEventSchema.is(envelope(example.body)), `${example.variant} without phase still validates`);
  const published = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "json-schema", "item.schema.json"), "utf8")) as { $defs: { [name: string]: { properties: { [field: string]: unknown }; required?: string[] } } };
  for (const name of ["Item", "ItemPatch"]) {
    assert.ok("phase" in published.$defs[name]!.properties, `the published json-schema ${name} has phase`);
    assert.ok(!(published.$defs[name]!.required ?? []).includes("phase"), `phase is optional on ${name}`);
  }
});

test("the reducer keeps a phase across patches that omit it, clears it on null, keeps an unknown value as it came, and adds none", () => {
  const state = reduceEvents([
    upsert(opened, 1),
    envelope({ type: "item.delta", itemId: "item-1", field: "text", chunk: "Reading." }, 2),
    upsert({ id: "item-1", status: "completed", text: "Reading." }, 3),
    upsert({ id: "item-2", kind: "assistant_message", native: { id: "msg_2", strength: "strong" }, status: "running", text: "", phase: "commentary" }, 4),
    upsert({ id: "item-2", status: "completed", text: "Gone.", phase: null }, 5),
    upsert({ id: "item-3", kind: "assistant_message", native: { id: "msg_3", strength: "strong" }, status: "completed", text: "Later.", phase: "x_newer_phase" }, 6),
    upsert({ id: "item-4", kind: "assistant_message", native: { id: "msg_4", strength: "strong" }, status: "running", text: "" }, 7),
    upsert({ id: "item-4", status: "completed", text: "Old." }, 8),
  ]);
  const phases = [...state.items.values()].map((item) => [item.id, item.text, Object.hasOwn(item, "phase") ? item.phase : "(none)"]);
  assert.deepEqual(phases, [
    ["item-1", "Reading.", "commentary"],
    ["item-2", "Gone.", "(none)"],
    ["item-3", "Later.", "x_newer_phase"],
    ["item-4", "Old.", "(none)"],
  ]);
});

/** The events in the ```json block that follows `<!-- assistant-phase-examples -->` in spec/v1/README.md. */
function documentedExamples(): AriEvent[] {
  const readme = fs.readFileSync(path.join(REPO_ROOT, "spec", "v1", "README.md"), "utf8");
  const match = /<!-- assistant-phase-examples -->\n```json\n([\s\S]*?)```/.exec(readme);
  assert.ok(match !== null, "spec/v1/README.md shows the example events");
  return match[1]!
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as AriEvent);
}

test("the example events spec/v1/README.md documents validate, and are the Codex driver's output for the live approval_allowed recording", async () => {
  const examples = documentedExamples();
  assert.deepEqual(
    examples.map((event) => (event.body.type === "item.upsert" ? [event.body.item.status, event.body.item.phase] : [])),
    [
      ["running", "commentary"],
      ["completed", "commentary"],
      ["completed", "final_answer"],
    ],
  );
  const ajvEvent = createSpecAjv().getSchema(defId("events.schema.json", "AriEvent"))!;
  for (const event of examples) {
    assert.ok(ari.AriEventSchema.is(event), `seq ${event.seq}: the generated validator`);
    assert.ok(ajvEvent(event), `seq ${event.seq}: the normative schema`);
  }
  const { run } = await replayCodex(path.join(REPO_ROOT, "test", "drivers", "codex", "recordings", "approval_allowed.ndjson"), { preAdmissionLiveCapture: true });
  for (const example of examples) {
    const produced = run.events.find((event) => event.seq === example.seq);
    assert.ok(produced !== undefined, `the replay has an event with seq ${example.seq}`);
    // The session id and the time differ on each replay; the rest is the driver's output.
    assert.deepEqual({ ...produced, at: example.at, sessionId: example.sessionId }, example, `seq ${example.seq}`);
  }
});
