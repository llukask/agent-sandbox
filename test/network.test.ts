import { test } from "node:test";
import assert from "node:assert/strict";
import {
  defaultAllowFileBody,
  ANTHROPIC_HOSTS,
  DEV_HOSTS,
  NIX_HOSTS,
} from "../src/network.ts";
import { parseAllowFile } from "../src/allowlist.ts";

// The user-level allow-file is seeded with this body on first run, then becomes
// the single source of truth — there are no network modes. So the body must
// parse to exactly the Anthropic + dev + Nix hosts the seed promises.
test("the default allow-file body seeds the Anthropic, dev, and Nix hosts", () => {
  const hosts = parseAllowFile(defaultAllowFileBody());
  for (const h of ANTHROPIC_HOSTS) assert.ok(hosts.includes(h), `missing ${h}`);
  for (const h of DEV_HOSTS) assert.ok(hosts.includes(h), `missing ${h}`);
  for (const h of NIX_HOSTS) assert.ok(hosts.includes(h), `missing ${h}`);
});

// Guard: `hostMatches` is exact-or-`*.`, so a bare `github.com` entry does NOT
// cover the subdomains real fetches go through — flake inputs and `go mod`
// download GitHub tarballs from codeload.github.com, and the gh CLI talks to
// api.github.com. Losing these silently re-breaks those flows.
test("the dev hosts cover the GitHub subdomains fetch tools actually use", () => {
  for (const h of ["codeload.github.com", "api.github.com"]) {
    assert.ok(DEV_HOSTS.includes(h), `missing ${h}`);
  }
});

// Guard: the body is meant to be edited by hand, so it must carry explanatory
// comments — in particular flagging that the Anthropic hosts are load-bearing.
test("the default body documents the host groups", () => {
  const body = defaultAllowFileBody();
  assert.match(body, /#/, "expected explanatory comments");
  assert.match(body, /anthropic/i);
});
