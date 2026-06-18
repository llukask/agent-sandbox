import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFlakeRef, resolveFlake, FlakeError } from "../src/flake.ts";

test("parseFlakeRef defaults to the `default` devShell", () => {
  assert.deepEqual(parseFlakeRef("."), { attr: "default" });
  assert.deepEqual(parseFlakeRef("  . "), { attr: "default" });
});

test("parseFlakeRef reads the attribute after #", () => {
  assert.deepEqual(parseFlakeRef(".#dev"), { attr: "dev" });
  assert.deepEqual(parseFlakeRef("#ci"), { attr: "ci" }); // lenient bare fragment
});

test("parseFlakeRef rejects non-workspace-root references", () => {
  assert.throws(() => parseFlakeRef("github:owner/repo"), FlakeError);
  assert.throws(() => parseFlakeRef("path:./nix"), FlakeError);
  assert.throws(() => parseFlakeRef("nixpkgs#hello"), FlakeError);
  assert.throws(() => parseFlakeRef(""), FlakeError);
});

test("parseFlakeRef rejects an empty or malformed attribute", () => {
  assert.throws(() => parseFlakeRef(".#"), FlakeError);
  assert.throws(() => parseFlakeRef(".#a b"), FlakeError);
  assert.throws(() => parseFlakeRef(".#a#b"), FlakeError);
});

test("resolveFlake reads flake.nix + flake.lock and carries the attribute", () => {
  const files: Record<string, string> = {
    "flake.nix": "{ outputs = _: {}; }",
    "flake.lock": '{"nodes":{}}',
  };
  const flake = resolveFlake(".#dev", (name) => files[name] ?? null);
  assert.deepEqual(flake, {
    attr: "dev",
    flakeNix: "{ outputs = _: {}; }",
    flakeLock: '{"nodes":{}}',
  });
});

test("resolveFlake fails when flake.nix is missing", () => {
  assert.throws(
    () => resolveFlake(".", () => null),
    (err: Error) => err instanceof FlakeError && /no flake\.nix/.test(err.message),
  );
});

test("resolveFlake requires a committed flake.lock", () => {
  const files: Record<string, string> = { "flake.nix": "{}" };
  assert.throws(
    () => resolveFlake(".", (name) => files[name] ?? null),
    (err: Error) => err instanceof FlakeError && /flake\.lock/.test(err.message),
  );
});
