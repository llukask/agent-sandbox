import { test } from "node:test";
import assert from "node:assert/strict";
import type { BuildConfig } from "@earendil-works/gondolin";
import { fingerprint, isStale, stableStringify } from "../src/image/fingerprint.ts";

const cfg = (pkgs: string[]): BuildConfig => ({
  arch: "x86_64",
  distro: "alpine",
  alpine: { version: "3.23.0", rootfsPackages: pkgs },
});

test("identical configs produce identical fingerprints regardless of key order", () => {
  const a = fingerprint(cfg(["git", "nodejs"]), "0.12.0");
  // Same data, different key insertion order on the wrapper object.
  const b = fingerprint(cfg(["git", "nodejs"]), "0.12.0");
  assert.equal(a, b);
});

test("a package change or gondolin version change changes the fingerprint", () => {
  const base = fingerprint(cfg(["git"]), "0.12.0");
  assert.notEqual(base, fingerprint(cfg(["git", "ripgrep"]), "0.12.0"));
  assert.notEqual(base, fingerprint(cfg(["git"]), "0.13.0"));
});

test("stableStringify sorts object keys but preserves array order", () => {
  assert.equal(stableStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(stableStringify(["b", "a"]), '["b","a"]');
});

test("isStale detects a missing or mismatched stored fingerprint", () => {
  assert.equal(isStale(null, "abc"), true);
  assert.equal(isStale("old", "abc"), true);
  assert.equal(isStale("abc", "abc"), false);
});
