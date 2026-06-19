import { test } from "node:test";
import assert from "node:assert/strict";
import { validateBuildConfig } from "@earendil-works/gondolin";
import { buildDockerfile, buildGuestConfig, BASE_IMAGE } from "../src/image/buildConfig.ts";

test("Dockerfile uses the Debian/glibc base and installs claude + tools", () => {
  const df = buildDockerfile();
  assert.match(df, new RegExp(`^FROM ${BASE_IMAGE}`, "m"));
  assert.match(BASE_IMAGE, /debian.*trixie/); // Debian (glibc) slim, no Node
  assert.match(df, /apt-get install .*\bgit\b/);
  assert.match(df, /apt-get install .*\bripgrep\b/);
  // claude is installed as the native binary, not via npm
  assert.ok(!df.includes("npm install"));
  assert.match(df, /claude\.ai\/install\.sh/);
  assert.match(df, /ln -s \S+ \/usr\/local\/bin\/claude/); // launcher onto PATH
  assert.match(df, /profile\.d\/claude-path\.sh/); // ~/.local/bin on PATH for /doctor
  assert.match(df, /\/etc\/gitconfig/);
});

test("overlay packages join the apt install; commands become trailing RUNs", () => {
  const df = buildDockerfile({ packages: ["jq", "python3"], commands: ["pip install ruff"] });
  assert.match(df, /apt-get install .*\bjq\b.*\bpython3\b/);
  assert.match(df, /\bgit\b/); // base packages still present
  // overlay command runs after the claude install
  assert.ok(df.indexOf("RUN pip install ruff") > df.indexOf("install.sh"));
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

test("a flake adds a nix builder stage that bakes the devShell in", () => {
  const flake = {
    attr: "dev",
    flakeNix: "{ outputs = _: {}; }",
    flakeLock: '{"nodes":{}}',
  };
  const df = buildDockerfile({}, undefined, flake);

  // A throwaway nixos/nix stage realizes and captures the devShell.
  assert.match(df, /^FROM nixos\/nix:\S+ AS devshell$/m);
  assert.match(df, /print-dev-env 'path:\/flake#dev'/);
  // The flake files are base64-injected (no build context is sent).
  assert.ok(df.includes(Buffer.from(flake.flakeNix, "utf8").toString("base64")));
  assert.ok(df.includes(Buffer.from(flake.flakeLock, "utf8").toString("base64")));
  // The store dirs are made writable so gondolin can clean up its work dir
  // (Nix ships them 0555, which breaks the non-root recursive rmSync).
  assert.match(df, /chmod -R u\+w \/nix/);
  // The realized closure + captured env are copied into the final image.
  assert.match(df, /^COPY --from=devshell \/nix \/nix$/m);
  assert.match(df, /COPY --from=devshell \/devshell-env\.sh \/etc\/profile\.d\/20-devshell\.sh/);
  // The final guest image still bakes claude + tools as usual.
  assert.match(df, /claude\.ai\/install\.sh/);

  // The builder stage precedes the final FROM, whose COPY pulls from it.
  assert.ok(df.indexOf("AS devshell") < df.indexOf("FROM debian"));
  assert.ok(df.indexOf("FROM debian") < df.indexOf("COPY --from=devshell"));
});

test("no flake means no nix stage (identical to before)", () => {
  const df = buildDockerfile();
  assert.ok(!df.includes("nixos/nix"));
  assert.ok(!df.includes("devshell"));
  assert.ok(!df.includes("print-dev-env"));
});

test("the flake builder respects a non-default devShell attribute", () => {
  const df = buildDockerfile({}, undefined, { attr: "default", flakeNix: "{}", flakeLock: "{}" });
  assert.match(df, /print-dev-env 'path:\/flake#default'/);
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
