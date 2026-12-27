// The text of a turn read as a slash command.

import assert from "node:assert/strict";
import { test } from "node:test";
import { slashCommandOf } from "../../src/driver-kit/index.ts";
import type { ContentBlock } from "../../src/index.ts";

const text = (value: string): ContentBlock => ({ type: "text", text: value });

test("a command is the slash, its name and the rest of the text", () => {
  assert.deepEqual(slashCommandOf([text("/review")]), { name: "review", args: "", rest: [] });
  assert.deepEqual(slashCommandOf([text("/acme:deploy  the api\nto staging \n")]), { name: "acme:deploy", args: "the api\nto staging", rest: [] });
  assert.deepEqual(slashCommandOf([text("/fix"), text("more")])?.rest, [text("more")]);
});

test("a path, a slash later in the text and content that does not start with text are ordinary prompts", () => {
  for (const content of [[text("/usr/bin is full")], [text("/")], [text("/ review")], [text(" /review")], [text("run /review")], [], [{ type: "resource_link" as const, uri: "file:///a", name: "a" }, text("/review")]]) {
    assert.equal(slashCommandOf(content as ContentBlock[]), undefined, JSON.stringify(content));
  }
});
