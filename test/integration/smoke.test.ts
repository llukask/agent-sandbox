/**
 * End-to-end smoke tests. These boot a real microVM and are slow + require
 * KVM and network access, so they are gated behind AGENT_SANDBOX_E2E=1 and
 * run via `npm run test:e2e`.
 *
 * They exercise the real integration seams that the unit tests stub:
 *   - the custom image actually boots and has claude on PATH
 *   - the FUSE workspace mount round-trips, and host-side ownership is the
 *     host user (the headline permission guarantee)
 *   - TLS to the Anthropic API verifies through gondolin's MITM CA
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import os from "node:os";
import {
  VM,
  RealFSProvider,
  ReadonlyProvider,
  createHttpHooks,
  ensureGuestAssets,
} from "@earendil-works/gondolin";
import { imageIdentity } from "../../src/image/ensureImage.ts";
import { GUEST_MITM_CA } from "../../src/vm/runClaude.ts";
import { createAllowlist } from "../../src/allowlist.ts";
import { getAssetVersion } from "@earendil-works/gondolin";

const ENABLED = process.env.AGENT_SANDBOX_E2E === "1";
const opts = { skip: ENABLED ? false : "set AGENT_SANDBOX_E2E=1 to run VM e2e tests" };

let workspace: string;
let vm: VM;
// Mutated at runtime to prove the live allow-file behaviour.
const allowlist = createAllowlist(["api.anthropic.com"]);

before(async () => {
  if (!ENABLED) return;
  // Point gondolin at the image our own builder produced (default overlay).
  const { fingerprint: fp } = imageIdentity({}, getAssetVersion());
  process.env.GONDOLIN_GUEST_DIR = join(
    os.homedir(),
    ".local/state/agent-sandbox/images",
    fp,
    "assets",
  );
  await ensureGuestAssets(); // throws if the image isn't built

  workspace = mkdtempSync(join(tmpdir(), "as-e2e-ws-"));
  // The host-controlled allow-file dir, masked read-only into the guest.
  const allowDir = join(workspace, ".agent-sandbox");
  mkdirSync(allowDir);
  writeFileSync(join(allowDir, "allowed-hosts"), "api.anthropic.com\n");

  const { httpHooks } = createHttpHooks({ isIpAllowed: allowlist.isIpAllowed });
  vm = await VM.create({
    vfs: {
      mounts: {
        "/workspace": new RealFSProvider(workspace),
        "/workspace/.agent-sandbox": new ReadonlyProvider(new RealFSProvider(allowDir)),
      },
    },
    httpHooks,
    memory: "2G",
    cpus: 2,
  });
});

after(async () => {
  if (!ENABLED) return;
  await vm?.close();
  if (workspace) rmSync(workspace, { recursive: true, force: true });
});

test("claude is installed and reports a version inside the guest", opts, async () => {
  // String form runs via /bin/sh -lc, which searches $PATH; the array form
  // would execute directly and not find claude on PATH.
  const r = await vm.exec("claude --version");
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /\d+\.\d+\.\d+/);
});

test("a file created in /workspace by the guest is owned by the host user", opts, async () => {
  const r = await vm.exec(["sh", "-c", "echo hi > /workspace/from-guest.txt"]);
  assert.equal(r.exitCode, 0, r.stderr);
  const path = join(workspace, "from-guest.txt");
  assert.equal(readFileSync(path, "utf8").trim(), "hi");
  // The headline guarantee: host writes happen as the host user regardless
  // of the guest uid.
  assert.equal(statSync(path).uid, os.userInfo().uid);
});

test("TLS to the Anthropic API verifies through the MITM CA", opts, async () => {
  // 401 is fine — it proves the TLS handshake + request succeeded. A cert
  // failure would be a non-zero curl exit instead.
  const r = await vm.exec(
    ["sh", "-c", `NODE_EXTRA_CA_CERTS=${GUEST_MITM_CA} curl -sS -o /dev/null -w '%{http_code}' https://api.anthropic.com/v1/models`],
  );
  assert.equal(r.exitCode, 0, `curl failed (cert trust?): ${r.stderr}`);
  assert.match(r.stdout, /^(200|401|403)$/, `unexpected status ${r.stdout}`);
});

test("the agent can read but not write the allow-file (read-only mask)", opts, async () => {
  const read = await vm.exec("cat /workspace/.agent-sandbox/allowed-hosts");
  assert.equal(read.exitCode, 0, read.stderr);
  assert.match(read.stdout, /api\.anthropic\.com/);

  const write = await vm.exec("echo evil.example >> /workspace/.agent-sandbox/allowed-hosts");
  assert.notEqual(write.exitCode, 0, "guest must not be able to write the allow-file");
  // Host file is untouched.
  assert.equal(readFileSync(join(workspace, ".agent-sandbox", "allowed-hosts"), "utf8").trim(), "api.anthropic.com");
});

test("the allowlist gate blocks a host (403), then allows it (200) after a live update", opts, async () => {
  // gondolin's proxy answers a disallowed host with HTTP 403 rather than
  // dropping the connection, so the guest gets a clear signal.
  const curl = "curl -sS --max-time 10 -o /dev/null -w '%{http_code}' https://example.com";

  const blocked = await vm.exec(curl);
  assert.equal(blocked.stdout.trim(), "403", `expected 403 before allowing, got ${blocked.stdout}`);

  // Simulate the host editing the project allow-file; the watcher would call this.
  allowlist.setSource("project", ["example.com"]);

  const allowed = await vm.exec(curl);
  assert.equal(allowed.stdout.trim(), "200", `expected 200 after allowing, got ${allowed.stdout}`);

  allowlist.setSource("project", []); // restore base-only for any later tests
});
