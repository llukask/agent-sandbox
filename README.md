# agent-sandbox

Run an interactive [Claude Code](https://claude.com/claude-code) session
inside a fast local microVM (via
[`@earendil-works/gondolin`](https://github.com/earendil-works/gondolin)),
with your current project mounted in and your host Claude login reused — so
you get a real isolation boundary around whatever the agent does without
re-authenticating every time.

```console
$ cd ~/dev/my-project
$ agent-sandbox
# … first run builds the guest image (a few minutes) …
# → an interactive `claude` session, already logged in, cwd = /workspace
```

## Why

A coding agent runs shell commands, installs packages, and edits files. Doing
that directly on your host trusts the agent (and everything it fetches) with
your whole machine. `agent-sandbox` puts the agent in a Linux microVM whose
filesystem and network access are mediated by gondolin:

- **Workspace only.** The current directory is mounted read-write at
  `/workspace`; nothing else on the host is visible to the agent.
- **Isolated Claude home.** The sandbox has its own `~/.claude` (a host-side
  directory under the state dir, shared across projects) — *not* your real
  one. Log in once inside a sandbox and that session is reused by every later
  run; your host `~/.claude` is never written, and the only thing read from it
  is your global `CLAUDE.md`, shared read-only into the sandbox.
- **Network allowlist.** Guest egress is limited to an allowlist (Anthropic
  endpoints by default, plus common dev hosts).
- **No permission headaches.** gondolin serves mounts from the host process,
  so files the agent creates in `/workspace` are owned by *you* on the host —
  no UID-mapping or `chown` dance.

## Requirements

- Linux with KVM (`/dev/kvm`; your user must be in the `kvm` group)
- QEMU and Node.js ≥ 24
- **Docker** (your user in the `docker` group) — the guest image is a Debian
  image built with `docker build`, so no root is needed
- `lz4`, `cpio`, `e2fsprogs` for the image build (the flake provides these)

The Nix flake builds a self-contained command with QEMU + the image-build
tools bundled in (Docker still comes from the host):

```console
$ nix run . -- --help            # run without installing
$ nix profile install .          # install `agent-sandbox` on your PATH
$ agent-sandbox
```

`packages.default` (a `buildNpmPackage`) wraps the binary so QEMU is on its
PATH, so it works anywhere — no dev shell or global QEMU needed. After
changing `package-lock.json`, refresh the pinned hash with
`nix run nixpkgs#prefetch-npm-deps -- package-lock.json` and update
`npmDepsHash` in `flake.nix`.

For development, the dev shell provides Node and QEMU:

```console
$ nix develop
$ npm install
$ npm test
$ npm run build          # produces dist/
$ node dist/cli.js --help
```

> **Note:** Bun is not supported — gondolin's userspace network/MITM stack
> crashes under Bun (`socket.@end is not a function`), so the Anthropic API
> is unreachable from the guest. Use Node.

## Usage

```
agent-sandbox [options] [-- <claude args>]

  --memory <size>        VM memory ceiling, e.g. 4G or 16G    (default: 24G)
  --cpus <n>             VM virtual CPUs                       (default: 12)
  --allow-host <host>    extra allowed egress host (repeatable)
  --image-rebuild        force rebuild of the guest image
  --allow-file <path>    project allow-file to read + watch (outside the workspace)
  --user-allow-file <p>  user-level allow-file shared across projects
  --workspace <path>     directory to mount instead of the cwd
  --state-dir <path>     override the image cache location
  --print-config         print the resolved config and exit
  -v, --verbose          verbose logging to stderr
  -h, --help             show this help
```

Anything after `--` is forwarded verbatim to `claude`. The VM is the isolation
boundary (claude runs as root inside it with `IS_SANDBOX=1`), so permission
prompts add no safety — agent-sandbox passes **`--dangerously-skip-permissions`
by default**. To take back control of the permission posture, pass a
`--permission-mode` (or the flag itself) and the default is suppressed:

```console
$ agent-sandbox -- --permission-mode default   # restore prompts
```

### What's allowed by default

There are no network "modes". Egress is governed entirely by the watched
allow-files described below. On first run, the **user-level** allow-file is
seeded with a sensible default set — the Anthropic endpoints (required for
Claude Code to function) plus common dev hosts (npm, PyPI, GitHub) — as
plain, commented entries. From then on that file is the single source of
truth: edit it to add hosts, or delete the dev lines for a stricter default.
`--allow-host <host>` adds extra hosts for a single run (handy for CI).

### Granting hosts at runtime (live allow-file)

You don't have to decide every host up front. agent-sandbox reads and
**watches** a host-controlled allow-file and applies changes to the running
sandbox immediately (new connections to a newly-allowed host succeed on
retry). One host pattern per line; `#` comments; `*.example.com` matches
subdomains.

There are two watched allow-files, layered on top of any `--allow-host` base:

- **User-level** (`<config-dir>/agent-sandbox/allowed-hosts`, e.g.
  `~/.config/agent-sandbox/allowed-hosts`) — shared across every project and
  seeded with the default hosts on first run. It lives outside any workspace,
  so the guest can never see or write it.
- **Project-level** (`<workspace>/.agent-sandbox/allowed-hosts`) — specific to
  this project and travels with it.

The effective allowlist is the union (base ∪ user ∪ project). The project file
lives in your repo, but agent-sandbox mounts `.agent-sandbox` **read-only**
into the VM, so the sandboxed agent can *read* the allowlist (to see what it
has) but **cannot write it** — granting access stays a deliberate, host-side
action. The typical loop:

1. the agent hits a blocked host and its request fails;
2. it tells you what it needs;
3. you add the host to `.agent-sandbox/allowed-hosts` on the host;
4. the change applies live and the agent retries.

`--allow-file <path>` and `--user-allow-file <path>` point at different
host-only files (e.g. a shared or CI allowlist). Both must be **outside** the
workspace — agent-sandbox refuses an in-workspace path, since the agent could
otherwise rewrite it through the read-write workspace mount.

### Diagnosing blocked hosts (egress log)

When step 1 above happens, the failure surfaces *inside* the guest, so it's
not always obvious which host was blocked. Every egress decision is therefore
recorded to structured JSON Lines logs under `<state-dir>/egress/` (e.g.
`~/.local/state/agent-sandbox/egress/`) — both denied and allowed hosts, each
with a timestamp, port, protocol, and the workspace that made the request.
Nothing is written to your terminal. The logs are rotated one file per UTC day
(`egress-YYYY-MM-DD.jsonl`); files older than 7 days are pruned automatically.

Review it with the `egress` subcommand:

```console
$ agent-sandbox egress              # hosts that were DENIED, by recency
HOST                  DENIALS  LAST SEEN (UTC)
crates.io                   1  2026-06-17T10:05:00.000Z
static.rust-lang.org        2  2026-06-17T10:02:00.000Z

$ agent-sandbox egress --allowed    # hosts the sandbox actually reached
$ agent-sandbox egress --json       # the aggregated summary as JSON
$ agent-sandbox egress --clear      # delete all daily logs
```

The report aggregates across all retained daily files (and across projects —
each entry records its workspace). So the loop becomes: agent's request fails →
`agent-sandbox egress` shows the blocked host → add it to an allow-file → it
applies live.

### The sandbox Claude home

The sandbox does **not** use your real `~/.claude`. It has a dedicated Claude
home on the host — `<state-dir>/claude-home/` (e.g.
`~/.local/state/agent-sandbox/claude-home/`) — bound in as the guest's
`~/.claude`, and shared across every project/sandbox on this machine.

It starts empty, so the first run drops you at a `claude` login; the
credentials persist into that directory and are reused by every later run. Two
consequences worth knowing:

- Your host `~/.claude` and `~/.claude.json` are never written, and the only
  file read from them is your global `~/.claude/CLAUDE.md` (see below) — so a
  sandbox can't corrupt your real config, history, or settings, and host-only
  `settings.json` references (loopback MCP servers, a statusline script) never
  leak into the VM to error there.
- Conversely, the sandbox does not inherit your host history, projects, or
  plugins. To reset the sandbox identity entirely, delete `claude-home/`.

**Shared memory.** Project memory already travels in: `CLAUDE.md` files in your
repo are visible because the workspace is mounted at `/workspace`. Your
*global* `~/.claude/CLAUDE.md` is also shared — it's copied read-only into the
guest's `~/.claude` on each run (re-copied so host edits track), so the sandbox
agent gets your user-level instructions without being able to modify the host
file. If you have no global `CLAUDE.md`, nothing is shared and nothing breaks.

## How it works

1. A custom **Debian** (glibc) guest image is built once and cached under
   `~/.local/state/agent-sandbox/images/<fingerprint>/`: `docker build` bakes
   Claude Code (the native binary, via the official installer), git, and ripgrep
   into a `debian:trixie-slim` image (no root needed), then gondolin turns it
   into VM assets with the kernel from Alpine's `linux-virt`.
2. The VM boots with `/workspace` → your cwd, and the sandbox Claude home
   (`<state-dir>/claude-home/.claude`) → the guest's `~/.claude`.
3. The sandbox `.claude.json` is written into the guest after boot and read
   back before shutdown (gondolin mounts are directory-scoped, so the single
   file is handled via the guest FS API).
4. `claude` runs as root in the guest (gondolin's FUSE mount is root-only) with
   `IS_SANDBOX=1` (so `--dangerously-skip-permissions` is allowed). TLS to the
   Anthropic API verifies because gondolin's guest init exports `SSL_CERT_FILE`
   (the system CAs plus its MITM CA) for every runtime.

## Customizing the guest image

Drop an `image.json` to add packages, run extra build steps, or bake in env.
It's read at startup and **folded into the image fingerprint**, so editing it
rebuilds the image on the next run automatically. Two layered locations (both
optional, merged user-then-project):

- **User-level** `~/.config/agent-sandbox/image.json` — tools you want everywhere.
- **Project-level** `<workspace>/.agent-sandbox/image.json` — committed with the repo.

```jsonc
{
  "baseImage": "ubuntu:24.04",                    // override the FROM (default: debian:trixie-slim)
  "packages": ["python3", "python3-pip", "jq"],  // apt packages (Debian base)
  "commands": ["pip install --break-system-packages ruff"], // extra RUN steps
  "env": { "MY_FLAG": "1" }                       // baked into the guest
}
```

`packages` are Debian/apt names; `commands` become Dockerfile `RUN`s after the
base setup. `baseImage` overrides the `FROM` line (default
`debian:trixie-slim`); the layered locations are merged user-then-project and
the last `baseImage` wins. Claude Code is installed as its native binary, so a
custom base no longer needs Node — it just needs `apt` (for `packages`), `bash`,
and `curl` + `ca-certificates` for the installer; a Debian/Ubuntu slim is the
safe choice. For total control (a non-Debian base, custom OCI image, etc.),
build your own assets with `gondolin build` and point `GONDOLIN_GUEST_DIR` at
them — agent-sandbox honors that and skips its own build.

### Refreshing dependencies (`rebuild`)

The image is cached by a fingerprint of its Dockerfile, so it's only rebuilt
when that content changes. The Dockerfile pins no versions (`apt-get install`,
and the Claude installer always fetches the latest binary), so an unchanged
config keeps serving the *same* baked dependencies indefinitely — even
`--image-rebuild` reuses docker's layer cache and won't pick up newer versions.

To pull the latest claude and tools, run the `rebuild` subcommand. It forces a
`docker build --no-cache`, re-packages the microVM assets, and exits without
starting a session:

```console
$ agent-sandbox rebuild           # update deps for the cwd's image overlay
$ agent-sandbox rebuild -v        # stream the docker build
```

## Development

- `npm test` — fast unit tests (`node:test`); no VM required.
- `npm run test:e2e` — boots a real VM (slow; needs KVM + network).
- Source is plain TypeScript run via Node's `--experimental-strip-types`; the
  shipped `dist/` is produced by `tsc`.
