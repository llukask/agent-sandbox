import { test } from "node:test";
import assert from "node:assert/strict";
import {
  defaultAllowFileBody,
  ANTHROPIC_HOSTS,
  DEV_HOSTS,
} from "../src/network.ts";
import { parseAllowFile } from "../src/allowlist.ts";

// The user-level allow-file is seeded with this body on first run, then becomes
// the single source of truth — there are no network modes. So the body must
// parse to exactly the Anthropic + dev hosts the old "dev" mode granted.
test("the default allow-file body seeds the Anthropic and dev hosts", () => {
  const hosts = parseAllowFile(defaultAllowFileBody());
  for (const h of ANTHROPIC_HOSTS) assert.ok(hosts.includes(h), `missing ${h}`);
  for (const h of DEV_HOSTS) assert.ok(hosts.includes(h), `missing ${h}`);
});

// Guard: the body is meant to be edited by hand, so it must carry explanatory
// comments — in particular flagging that the Anthropic hosts are load-bearing.
test("the default body documents the host groups", () => {
  const body = defaultAllowFileBody();
  assert.match(body, /#/, "expected explanatory comments");
  assert.match(body, /anthropic/i);
});
