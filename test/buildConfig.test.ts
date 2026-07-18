import { test } from "node:test";
import assert from "node:assert/strict";
import { validateBuildConfig } from "@earendil-works/gondolin";
import {
  buildDockerfile,
  buildGuestConfig,
  BASE_IMAGE,
  GUEST_INIT_EXTRA,
} from "../src/image/buildConfig.ts";

test("Dockerfile uses the Debian/glibc base and installs claude + tools", () => {
  const df = buildDockerfile();
  assert.match(df, new RegExp(`^FROM ${BASE_IMAGE}`, "m"));
  assert.match(BASE_IMAGE, /debian.*trixie/); // Debian (glibc) slim, no Node
  assert.match(df, /apt-get install .*\bgit\b/);
  assert.match(df, /apt-get install .*\bripgrep\b/);
  // resize2fs (e2fsprogs) must be in the guest: gondolin's boot-time root-disk
  // grow (VMOptions rootfs.size) runs it, and debian slim doesn't ship it.
  assert.match(df, /apt-get install .*\be2fsprogs\b/);
  // claude is installed as the native binary, not via npm
  assert.ok(!df.includes("npm install"));
  assert.match(df, /claude\.ai\/install\.sh/);
  assert.match(df, /ln -s \S+ \/usr\/local\/bin\/claude/); // launcher onto PATH
  assert.match(df, /profile\.d\/claude-path\.sh/); // ~/.local/bin on PATH for /doctor
  assert.match(df, /\/etc\/gitconfig/);
});

test("overlay packages join the apt install", () => {
  const df = buildDockerfile({ packages: ["jq", "python3"], commands: ["pip install ruff"] });
  assert.match(df, /apt-get install .*\bjq\b.*\bpython3\b/);
  assert.match(df, /\bgit\b/); // base packages still present
});

// Overlay commands run inside the booted VM (first boot per workspace), NOT in
// docker build: docker-side RUNs can produce rootfs content gondolin's OCI
// packaging can't handle (e.g. a Nix store's read-only dirs + absolute
// symlinks), and host-side docker gives project overlays unrestricted network.
// A command leaking back into the Dockerfile would silently reintroduce both.
test("overlay commands do not appear in the Dockerfile", () => {
  const df = buildDockerfile({ commands: ["pip install ruff"] });
  assert.ok(!df.includes("pip install ruff"));
});

test("bakes the README into the image when provided", () => {
  const readme = "# agent-sandbox\nhello & 'world'\n";
  const df = buildDockerfile({}, readme);
  const b64 = Buffer.from(readme, "utf8").toString("base64");
  // embedded as base64 (no build context is sent), decoded into the guest path
  assert.ok(df.includes(b64));
  assert.match(df, /base64 -d > \/etc\/agent-sandbox\/README\.md/);
});

test("omits the README baking step when none is provided", () => {
  assert.ok(!buildDockerfile().includes("README.md"));
});

test("overlay baseImage overrides the FROM line", () => {
  const df = buildDockerfile({ baseImage: "ubuntu:24.04" });
  assert.match(df, /^FROM ubuntu:24.04$/m);
  assert.ok(!df.includes(BASE_IMAGE)); // the default base is not used
  assert.match(df, /apt-get install/); // still bakes the same tooling on top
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

// devtmpfs provides no /dev/fd, and bash process substitution `<(...)` needs
// it (nix develop's get-env.sh, among others). The init-extra script recreates
// the conventional symlinks on every boot; losing this wiring silently breaks
// those tools again.
test("guest config wires the init-extra script that restores /dev/fd", () => {
  const cfg = buildGuestConfig({
    arch: "x86_64",
    imageTag: "t:1",
    initExtraPath: "/work/init-extra.sh",
  });
  assert.ok(validateBuildConfig(cfg));
  assert.equal(cfg.init?.rootfsInitExtra, "/work/init-extra.sh");
  assert.match(GUEST_INIT_EXTRA, /ln -s \/proc\/self\/fd \/dev\/fd/);
});
