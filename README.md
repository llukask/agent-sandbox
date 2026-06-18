# agent-sandbox

Run an interactive [Claude Code](https://claude.com/claude-code) session
inside a fast local microVM (via
[`@earendil-works/gondolin`](https://github.com/earendil-works/gondolin)),
with your current project mounted.

```console
$ cd ~/dev/my-project
$ agent-sandbox
# … first run builds the guest image (a few minutes) …
# → an interactive `claude` session, cwd = /workspace
```

## Why

A coding agent may run arbitrary shell commands. Doing
that directly on your host trusts the agent (and everything it fetches) with
your whole machine. `agent-sandbox` puts the agent in a Linux microVM whose
filesystem and network access are mediated by gondolin:

- **Workspace only.** The current directory is mounted read-write at
  `/workspace`; nothing else on the host is visible to the agent.
- **Isolated Claude home.** The sandbox has its own `~/.claude` (under the state
  dir, shared across projects) — *not* your real one. Log in once; later runs
  reuse the session.
- **Network allowlist.** Guest egress is limited to an allowlist (Anthropic
  endpoints by default, plus common dev hosts).
- **No permission headaches.** gondolin serves mounts from the host process, so
  files the agent creates in `/workspace` are owned by *you* — no UID-mapping or
  `chown` dance.

## Requirements

- Linux with KVM (`/dev/kvm`; your user in the `kvm` group)
- QEMU and Node.js ≥ 24
- Docker (your user in the `docker` group) — the guest image is built with
  `docker build`, so no root is needed
- `lz4`, `cpio`, `e2fsprogs` for the image build

The Nix flake bundles QEMU and the image-build tools (Docker still comes from
the host):

```console
$ nix run . -- --help       # run without installing
$ nix profile install .     # install `agent-sandbox` on your PATH
$ agent-sandbox
```

After changing `package-lock.json`, refresh the pinned hash with
`nix run nixpkgs#prefetch-npm-deps -- package-lock.json` and update
`npmDepsHash` in `flake.nix`.

For development:

```console
$ nix develop
$ npm install && npm test
$ npm run build             # produces dist/
```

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
  --state-dir <path>     state dir for images, egress logs + Claude home
                         (default: ~/.local/state/agent-sandbox)
  --print-config         print the resolved config and exit
  -v, --verbose          verbose logging to stderr
  -h, --help             show this help
```

Anything after `--` is forwarded verbatim to `claude`. The VM is the isolation
boundary (claude runs as root inside it with `IS_SANDBOX=1`), so permission
prompts add no safety — agent-sandbox passes **`--dangerously-skip-permissions`
by default**. Pass a `--permission-mode` (or the flag itself) to take back
control:

```console
$ agent-sandbox -- --permission-mode default   # restore prompts
```

## Network allowlist

Egress is governed by two **live-watched**
allow-files; edits apply to the running sandbox immediately (a new connection to
a newly-allowed host succeeds on retry). One host pattern per line; `#`
comments; `*.example.com` matches subdomains. The effective allowlist is the
union of both files plus any `--allow-host`.

- **User-level** (`~/.config/agent-sandbox/allowed-hosts`) — shared across
  projects, seeded on first run with the Anthropic endpoints (required) plus
  common dev hosts (npm, PyPI, GitHub). It lives outside any workspace, so the
  guest can't reach it.
- **Project-level** (`<workspace>/.agent-sandbox/allowed-hosts`) — travels with
  the repo. agent-sandbox mounts `.agent-sandbox` **read-only**, so the agent
  can read the allowlist but can't grant itself access.

The typical loop: the agent hits a blocked host and its request fails → it tells
you what it needs → you add the host on the host side → the change applies live
and it retries. `--allow-host` adds a host for a single run (handy for CI);
`--allow-file` / `--user-allow-file` point at alternate host-only files (both
must be **outside** the workspace, or the agent could rewrite them through the
workspace mount).

### Diagnosing blocked hosts

A blocked request fails *inside* the guest, so it's not always obvious which
host was denied. Every egress decision is recorded to JSON Lines under
`<state-dir>/egress/` (one file per UTC day, `egress-YYYY-MM-DD.jsonl`, pruned
after 7 days) — each line records the host, decision, port, protocol, and
workspace. Review it with the `egress` subcommand:

```console
$ agent-sandbox egress              # hosts that were DENIED, by recency
$ agent-sandbox egress --allowed    # hosts the sandbox actually reached
$ agent-sandbox egress --json       # the aggregated summary as JSON
$ agent-sandbox egress --clear      # delete all daily logs
```

The report aggregates across all retained days and projects (each entry records
its workspace).

## The sandbox Claude home

The sandbox does **not** use your real `~/.claude`. It keeps a dedicated home
under `<state-dir>/claude-home/` (its `.claude` bound in as the guest's
`~/.claude`), shared across every project on this machine. It starts empty, so
the first run drops you at a `claude` login; credentials persist there and are
reused later.

- Your host `~/.claude` / `~/.claude.json` are never written, so a sandbox can't
  corrupt your real config, history, or settings.
- The sandbox doesn't inherit your host history, projects, or plugins. To reset
  it, delete `claude-home/`.

Your **global** `~/.claude/CLAUDE.md` is shared read-only — copied into the
guest on each run (re-copied so host edits track), so the sandbox gets your
user-level instructions without being able to modify the host file. Project
`CLAUDE.md` files travel in automatically via the `/workspace` mount.

## How it works

1. A custom Debian guest image is built once and cached under
   `<state-dir>/images/<fingerprint>/`: `docker build` bakes Claude Code (the
   native binary, via the official installer), git, and ripgrep into
   `debian:trixie-slim` (no root needed), then gondolin turns it into VM assets
   with the kernel from Alpine's `linux-virt`.
2. The VM boots with `/workspace` → your cwd and the sandbox Claude home → the
   guest's `~/.claude`.
3. `claude` runs as root in the guest with `IS_SANDBOX=1`. The sandbox
   `.claude.json` is written into the guest after boot and read back before
   shutdown.

## Customizing the guest image

Drop an `image.json` to add packages, run extra build steps, or bake in env.
It's folded into the image fingerprint, so editing it rebuilds the image on the
next run. Two optional locations, merged user-then-project (last `baseImage`
wins):

- **User-level** `~/.config/agent-sandbox/image.json` — tools you want everywhere.
- **Project-level** `<workspace>/.agent-sandbox/image.json` — committed with the repo.

```jsonc
{
  "baseImage": "ubuntu:24.04",                              // override the FROM (default: debian:trixie-slim)
  "packages": ["python3", "python3-pip", "jq"],            // apt packages (Debian base)
  "commands": ["pip install --break-system-packages ruff"],// extra RUN steps
  "env": { "MY_FLAG": "1" }                                 // baked into the guest
}
```

Claude Code is installed as its native binary, so a custom base just needs
`apt`, `bash`, and `curl` + `ca-certificates` for the installer — a
Debian/Ubuntu slim is the safe choice.

### Replicating a Nix flake devShell

If your project defines its toolchain with a flake `devShell`, agent-sandbox can
replicate it inside the guest. Opt in with the `devShell` key in `image.json` or
the `--flake` flag (the flag wins):

```jsonc
// .agent-sandbox/image.json
{ "devShell": "." }          // or ".#dev" to pick a named devShell
```

```console
$ agent-sandbox --flake .          # one-off, overrides image.json
```

The devShell is realized **at image-build time** (host-side, during the
`docker build`, where the network isn't allowlist-gated): a throwaway
`nixos/nix` build stage builds the shell's inputs, `nix print-dev-env` captures
its environment into `/etc/profile.d`, and the realized store closure is copied
into the guest. So the VM boots with the toolchain already on `PATH` — there's
no nix daemon at runtime, the rootfs stays read-only, and the egress allowlist
is untouched (all fetching happened during the build). Editing `flake.nix` or
`flake.lock` changes the image fingerprint, so the next run rebuilds.

Phase 1 has a few limits, by design:

- **Workspace-root flake only.** The reference must be `"."` or `".#<shell>"`;
  the `flake.nix` + `flake.lock` are injected into the build, so a flake in a
  subdirectory or a flake that imports sibling `.nix` files or self-references
  `path:./.` isn't supported yet. Toolchain devShells (`buildInputs = [ … ]`)
  are the sweet spot.
- **A committed `flake.lock` is required** — it pins the inputs (the build is
  otherwise non-reproducible) and is what keys the image cache.
- **Build-time snapshot.** The devShell is frozen at build time; your live
  source still arrives via the `/workspace` mount, but a `shellHook` that builds
  the project won't see live edits.
- **Bigger images / slower first build.** The copied Nix store closure adds size
  and the first build downloads + builds it. Run with `-v` to stream progress.

### Refreshing dependencies (`rebuild`)

The image is cached by a fingerprint of its Dockerfile, which pins no versions,
so an unchanged config keeps serving the *same* baked dependencies — even
`--image-rebuild` reuses docker's layer cache. To pull the latest claude and
tools, run `rebuild`: it forces `docker build --no-cache`, re-packages the VM
assets, and exits without starting a session.

```console
$ agent-sandbox rebuild           # update deps for the cwd's image
$ agent-sandbox rebuild -v        # stream the docker build
```

## Development

- `npm test` — fast unit tests (`node:test`); no VM required.
- `npm run test:e2e` — boots a real VM (slow; needs KVM + network).
- Source is TypeScript run via Node's `--experimental-strip-types`; the shipped
  `dist/` is produced by `tsc`.
