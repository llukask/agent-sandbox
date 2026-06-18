import { test } from "node:test";
import assert from "node:assert/strict";
import { parseImageOverlay, mergeOverlays, ImageOverlayError } from "../src/imageOverlay.ts";

test("parses the supported fields and ignores unknown keys", () => {
  const o = parseImageOverlay(
    JSON.stringify({
      baseImage: "ubuntu:24.04",
      packages: ["jq"],
      commands: ["echo hi"],
      env: { A: "1" },
      future: 42,
    }),
  );
  assert.deepEqual(o, {
    baseImage: "ubuntu:24.04",
    packages: ["jq"],
    commands: ["echo hi"],
    env: { A: "1" },
  });
});

test("rejects an empty or non-string baseImage", () => {
  assert.throws(() => parseImageOverlay('{"baseImage":""}'), ImageOverlayError);
  assert.throws(() => parseImageOverlay('{"baseImage":"  "}'), ImageOverlayError);
  assert.throws(() => parseImageOverlay('{"baseImage":42}'), ImageOverlayError);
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

test("parses and validates the devShell field", () => {
  assert.equal(parseImageOverlay('{"devShell":".#dev"}').devShell, ".#dev");
  assert.throws(() => parseImageOverlay('{"devShell":""}'), ImageOverlayError);
  assert.throws(() => parseImageOverlay('{"devShell":42}'), ImageOverlayError);
});

test("mergeOverlays lets the later devShell win", () => {
  assert.equal(mergeOverlays([{ devShell: "." }, { devShell: ".#dev" }]).devShell, ".#dev");
  // an overlay without devShell does not clear an earlier one
  assert.equal(mergeOverlays([{ devShell: "." }, { packages: ["jq"] }]).devShell, ".");
});

test("mergeOverlays lets the later baseImage win", () => {
  assert.equal(mergeOverlays([{ baseImage: "a:1" }, { baseImage: "b:2" }]).baseImage, "b:2");
  // an overlay without baseImage does not clear an earlier one
  assert.equal(mergeOverlays([{ baseImage: "a:1" }, { packages: ["jq"] }]).baseImage, "a:1");
});

test("mergeOverlays omits empty fields", () => {
  assert.deepEqual(mergeOverlays([{}, {}]), {});
});
