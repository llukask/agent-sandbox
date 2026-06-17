import { test } from "node:test";
import assert from "node:assert/strict";
import { validateBuildConfig } from "@earendil-works/gondolin";
import { buildDockerfile, buildGuestConfig, BASE_IMAGE } from "../src/image/buildConfig.ts";

test("Dockerfile uses the Debian/glibc Node base and installs claude + tools", () => {
  const df = buildDockerfile();
  assert.match(df, new RegExp(`^FROM ${BASE_IMAGE}`, "m"));
  assert.match(BASE_IMAGE, /bookworm/); // Debian (glibc), not Alpine
  assert.match(df, /apt-get install .*\bgit\b/);
  assert.match(df, /apt-get install .*\bripgrep\b/);
  assert.match(df, /npm install -g @anthropic-ai\/claude-code/);
  assert.match(df, /\/etc\/gitconfig/);
});

test("overlay packages join the apt install; commands become trailing RUNs", () => {
  const df = buildDockerfile({ packages: ["jq", "python3"], commands: ["pip install ruff"] });
  assert.match(df, /apt-get install .*\bjq\b.*\bpython3\b/);
  assert.match(df, /\bgit\b/); // base packages still present
  // overlay command runs after the claude install
  assert.ok(df.indexOf("RUN pip install ruff") > df.indexOf("claude-code"));
});

test("overlay env becomes ENV lines, quoted", () => {
  const df = buildDockerfile({ env: { FOO: "a b", BAR: "x" } });
  assert.match(df, /^ENV FOO="a b"$/m);
  assert.match(df, /^ENV BAR="x"$/m);
});

// claude runs as root (FUSE mount is root-only), so no guest user is created.
test("does not create a guest user", () => {
  const df = buildDockerfile();
  assert.ok(!/adduser|useradd/.test(df));
});

test("guest config references the prebuilt image, never pulls, empty postBuild", () => {
  const cfg = buildGuestConfig({ arch: "x86_64", imageTag: "agent-sandbox-guest:abc", env: { A: "1" } });
  assert.ok(validateBuildConfig(cfg));
  assert.equal(cfg.oci!.image, "agent-sandbox-guest:abc");
  assert.equal(cfg.oci!.pullPolicy, "never");
  assert.equal(cfg.alpine!.kernelPackage, "linux-virt"); // kernel still from Alpine
  assert.deepEqual(cfg.postBuild!.commands, []);
  assert.deepEqual(cfg.env, { A: "1" });
});

test("guest config leaves env unset when none is given", () => {
  assert.equal(buildGuestConfig({ arch: "x86_64", imageTag: "t:1" }).env, undefined);
});
