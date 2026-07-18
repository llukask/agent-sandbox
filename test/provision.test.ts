import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkpointKey,
  runProvisionCommands,
  ProvisionError,
  type ProvisionRunner,
} from "../src/vm/provision.ts";
import { createLogger } from "../src/log.ts";
import { Writable } from "node:stream";

function nullOutput(): NodeJS.WritableStream {
  return new Writable({ write: (_c, _e, cb) => cb() });
}

interface ExecCall {
  command: string[];
  env: Record<string, string>;
  cwd: string;
}

function recordingRunner(exitCodes: number[]): { runner: ProvisionRunner; calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  return {
    calls,
    runner: {
      exec: (command, options) => {
        calls.push({ command: [...command], env: { ...options.env }, cwd: options.cwd });
        return Promise.resolve({ exitCode: exitCodes[calls.length - 1] ?? 0 });
      },
    },
  };
}

// Existing checkpoints must survive this feature: a config without commands
// has to keep resolving to the pre-existing lineage (the bare build ID).
test("checkpointKey is the bare build ID when there are no commands", () => {
  assert.equal(checkpointKey("build-1", []), "build-1");
});

// Editing commands must start a fresh lineage (they only run on first boot,
// so reusing the old checkpoint would silently skip the new commands).
test("checkpointKey changes when commands change, deterministically", () => {
  const a = checkpointKey("build-1", ["echo one"]);
  const b = checkpointKey("build-1", ["echo two"]);
  const a2 = checkpointKey("build-1", ["echo one"]);
  assert.notEqual(a, "build-1");
  assert.notEqual(a, b);
  assert.equal(a, a2);
});

// Same commands on a new image must still key to the new image's lineage.
test("checkpointKey incorporates the build ID", () => {
  assert.notEqual(checkpointKey("build-1", ["x"]), checkpointKey("build-2", ["x"]));
});

test("runs each command in order via a login shell in /workspace with the guest env", async () => {
  const { runner, calls } = recordingRunner([0, 0]);
  await runProvisionCommands(runner, ["apt-get install -y jq", "pip install ruff"], {
    guestHome: "/opt/agent-home",
    hostEnv: {},
    logger: createLogger(false),
    output: nullOutput(),
  });
  assert.equal(calls.length, 2);
  // login shell so the image's profile.d PATH entries apply, like the claude launch
  assert.deepEqual(calls[0].command, ["/bin/bash", "-lc", "apt-get install -y jq"]);
  assert.deepEqual(calls[1].command.slice(2), ["pip install ruff"]);
  assert.equal(calls[0].cwd, "/workspace");
  assert.equal(calls[0].env.HOME, "/opt/agent-home", "installs must land on the persistent home");
});

// A failed command must abort the sequence (later commands often depend on
// earlier ones) and name the culprit — the user sees this instead of a session.
test("stops at the first failing command and names it in the error", async () => {
  const { runner, calls } = recordingRunner([0, 7, 0]);
  await assert.rejects(
    runProvisionCommands(runner, ["ok", "boom", "never"], {
      guestHome: "/opt/agent-home",
      hostEnv: {},
      logger: createLogger(false),
      output: nullOutput(),
    }),
    (err: Error) => {
      assert.ok(err instanceof ProvisionError);
      assert.match(err.message, /boom/);
      assert.match(err.message, /exit code 7/);
      return true;
    },
  );
  assert.equal(calls.length, 2, "the command after the failure must not run");
});
