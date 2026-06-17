import { test } from "node:test";
import assert from "node:assert/strict";
import { parseImageOverlay, mergeOverlays, ImageOverlayError } from "../src/imageOverlay.ts";

test("parses the supported fields and ignores unknown keys", () => {
  const o = parseImageOverlay(
    JSON.stringify({ packages: ["jq"], commands: ["echo hi"], env: { A: "1" }, future: 42 }),
  );
  assert.deepEqual(o, { packages: ["jq"], commands: ["echo hi"], env: { A: "1" } });
});

test("an empty object is a valid (no-op) overlay", () => {
  assert.deepEqual(parseImageOverlay("{}"), {});
});

test("rejects malformed JSON and wrong field types", () => {
  assert.throws(() => parseImageOverlay("{not json"), ImageOverlayError);
  assert.throws(() => parseImageOverlay("[]"), ImageOverlayError);
  assert.throws(() => parseImageOverlay('{"packages":"jq"}'), ImageOverlayError);
  assert.throws(() => parseImageOverlay('{"packages":[1]}'), ImageOverlayError);
  assert.throws(() => parseImageOverlay('{"env":{"A":1}}'), ImageOverlayError);
});

test("mergeOverlays unions packages, concatenates commands in order, env later-wins", () => {
  const merged = mergeOverlays([
    { packages: ["a", "b"], commands: ["one"], env: { X: "user", Y: "u" } },
    { packages: ["b", "c"], commands: ["two"], env: { X: "project" } },
  ]);
  assert.deepEqual(merged.packages, ["a", "b", "c"]);
  assert.deepEqual(merged.commands, ["one", "two"]);
  assert.deepEqual(merged.env, { X: "project", Y: "u" });
});

test("mergeOverlays omits empty fields", () => {
  assert.deepEqual(mergeOverlays([{}, {}]), {});
});
