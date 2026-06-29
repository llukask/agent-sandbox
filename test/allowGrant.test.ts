import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  appendAllowPattern,
  normalizeAllowPattern,
  validateAllowPattern,
} from "../src/pi/allowGrant.ts";

async function makeTempDir(): Promise<string> {
  await mkdir("tmp", { recursive: true });
  return mkdtemp(join("tmp", "allow-grant-"));
}

describe("validateAllowPattern", () => {
  it("guards against broad wildcard grants that would open the whole sandbox network", () => {
    assert.equal(validateAllowPattern("*").ok, false);
    assert.equal(validateAllowPattern("*.com").ok, false);
    assert.equal(validateAllowPattern("api.*.example.com").ok, false);
  });

  it("accepts exact hosts and constrained subdomain wildcards", () => {
    assert.deepEqual(validateAllowPattern(" Registry.NpmJS.org "), {
      ok: true,
      pattern: "registry.npmjs.org",
      wildcard: false,
    });
    assert.deepEqual(validateAllowPattern("*.example.com"), {
      ok: true,
      pattern: "*.example.com",
      wildcard: true,
    });
  });

  it("rejects URLs, ports, comments, and shell-like whitespace so the allow-file stays host-pattern-only", () => {
    for (const input of [
      "https://example.com",
      "example.com:443",
      "example.com/path",
      "example.com # comment",
      "example.com && curl evil.test",
      "bad_label.example.com",
    ]) {
      assert.equal(validateAllowPattern(input).ok, false, input);
    }
  });
});

describe("appendAllowPattern", () => {
  it("deduplicates existing grants so repeated approvals do not bloat the allow-file", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "allowed-hosts");
    await writeFile(file, "# existing\nregistry.npmjs.org\n", "utf8");

    const result = await appendAllowPattern(file, "Registry.NpmJS.org", {
      reason: "install dependencies",
    });

    assert.equal(result.status, "already-present");
    assert.equal(await readFile(file, "utf8"), "# existing\nregistry.npmjs.org\n");
  });

  it("appends approved grants with an audit comment and normalized host", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "nested", "allowed-hosts");

    const result = await appendAllowPattern(file, "Example.COM", {
      reason: "fetch release metadata",
      now: new Date("2026-01-02T03:04:05.000Z"),
    });

    assert.equal(result.status, "added");
    assert.equal(normalizeAllowPattern("Example.COM"), "example.com");
    assert.equal(
      await readFile(file, "utf8"),
      "# Added by pi agent-sandbox after user approval at 2026-01-02T03:04:05.000Z: fetch release metadata\nexample.com\n",
    );
  });
});
