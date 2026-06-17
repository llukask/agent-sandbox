import { test } from "node:test";
import assert from "node:assert/strict";
import type { HttpIpAllowInfo } from "@earendil-works/gondolin";
import { parseAllowFile, hostMatches, createAllowlist } from "../src/allowlist.ts";

const info = (hostname: string): HttpIpAllowInfo => ({
  hostname,
  ip: "10.0.0.1",
  family: 4,
  port: 443,
  protocol: "https",
});

test("parseAllowFile strips comments/blanks, trims, lowercases, de-dupes", () => {
  const out = parseAllowFile("api.foo.com\n  # a comment\n\nAPI.foo.com\nbar.dev # inline\n");
  assert.deepEqual(out, ["api.foo.com", "bar.dev"]);
});

test("hostMatches: exact and subdomain wildcard; bare * is not a match-all", () => {
  assert.ok(hostMatches("api.foo.com", "api.foo.com"));
  assert.ok(!hostMatches("evil.com", "api.foo.com"));
  assert.ok(hostMatches("a.foo.com", "*.foo.com"));
  assert.ok(hostMatches("a.b.foo.com", "*.foo.com"));
  // wildcard does not match the apex
  assert.ok(!hostMatches("foo.com", "*.foo.com"));
  // A bare "*" must NOT be an allow-everything escape hatch: egress has to be
  // an explicit set of hosts, so "*" matches nothing.
  assert.ok(!hostMatches("anything.example", "*"));
});

test("createAllowlist gates on the base set", () => {
  const al = createAllowlist(["api.anthropic.com"]);
  assert.ok(al.isIpAllowed(info("api.anthropic.com")));
  assert.ok(!al.isIpAllowed(info("github.com")));
});

// The whole point: file edits must take effect on subsequent checks without
// rebuilding the gate.
test("createAllowlist reflects source updates live", () => {
  const al = createAllowlist(["api.anthropic.com"]);
  assert.ok(!al.isIpAllowed(info("pkg.go.dev")));

  al.setSource("project", ["pkg.go.dev", "*.npmjs.org"]);
  assert.ok(al.isIpAllowed(info("pkg.go.dev")));
  assert.ok(al.isIpAllowed(info("registry.npmjs.org")));
  assert.ok(al.isIpAllowed(info("api.anthropic.com")), "base still allowed");

  al.setSource("project", []); // file emptied -> revert
  assert.ok(!al.isIpAllowed(info("pkg.go.dev")));
});

// user and project files layer independently; updating one must not drop the
// other's contribution.
test("multiple named sources layer additively and independently", () => {
  const al = createAllowlist([]);
  al.setSource("user", ["user.example"]);
  al.setSource("project", ["proj.example"]);
  assert.ok(al.isIpAllowed(info("user.example")));
  assert.ok(al.isIpAllowed(info("proj.example")));

  // Re-writing the project source leaves the user source intact.
  al.setSource("project", []);
  assert.ok(al.isIpAllowed(info("user.example")));
  assert.ok(!al.isIpAllowed(info("proj.example")));
});

test("effective() returns the de-duplicated union of base and all sources", () => {
  const al = createAllowlist(["api.anthropic.com"]);
  al.setSource("user", ["api.anthropic.com", "u.dev"]);
  al.setSource("project", ["p.dev"]);
  assert.deepEqual(al.effective().sort(), ["api.anthropic.com", "p.dev", "u.dev"]);
});
