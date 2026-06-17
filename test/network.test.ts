import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildAllowedHosts,
  ANTHROPIC_HOSTS,
  DEV_HOSTS,
} from "../src/network.ts";

// Guards: claude is useless without the Anthropic endpoints, so every
// mode must include them — even host-list, where the user supplies extras.
test("every mode includes the Anthropic core hosts", () => {
  for (const mode of ["minimal", "dev", "host-list"] as const) {
    const hosts = buildAllowedHosts(mode, []);
    for (const h of ANTHROPIC_HOSTS) assert.ok(hosts.includes(h), `${mode} missing ${h}`);
  }
});

test("dev mode adds the package/registry hosts; minimal does not", () => {
  const dev = buildAllowedHosts("dev", []);
  const minimal = buildAllowedHosts("minimal", []);
  for (const h of DEV_HOSTS) {
    assert.ok(dev.includes(h), `dev missing ${h}`);
    assert.ok(!minimal.includes(h), `minimal should not include ${h}`);
  }
});

test("extra hosts are appended in every mode and de-duplicated", () => {
  const hosts = buildAllowedHosts("minimal", ["example.com", "example.com"]);
  assert.ok(hosts.includes("example.com"));
  assert.equal(hosts.filter((h) => h === "example.com").length, 1);
  // no duplicates overall
  assert.equal(hosts.length, new Set(hosts).size);
});
