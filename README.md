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
- **Persistent per-project VM.** The guest image is only a base. Each workspace
  gets a checkpointed root disk, so tools installed at runtime (`apt`, `npm`,
  `pip`, `cargo`, …) are still there in later sessions for that workspace.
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

### Claude Code mode

```
agent-sandbox [options] [-- <claude args>]

  --memory <size>        VM memory ceiling, e.g. 4G or 16G    (default: 24G)
  --cpus <n>             VM virtual CPUs                       (default: 12)
  --allow-host <host>    extra allowed egress host (repeatable)
  --image-rebuild        force rebuild of the guest image
  --allow-file <path>    project allow-file to read + watch (outside the workspace)
  --user-allow-file <p>  user-level allow-file shared across projects
  --workspace <path>     directory to mount instead of the cwd
  --cache-dir <path>     guest images       (default: ~/.cache/agent-sandbox)
  --state-dir <path>     workspace VM checkpoints + egress logs
                         (default: ~/.local/state/agent-sandbox)
  --data-dir <path>      sandbox Claude home (default: ~/.local/share/agent-sandbox)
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

### Pi extension mode

`agent-sandbox` can also be loaded as a [Pi](https://pi.dev/) package. In this
mode Pi stays on the host, while Pi's shell and filesystem tools are overridden
to operate inside the same Gondolin VM with the workspace mounted at
`/workspace`:

```console
$ pi -e /path/to/agent-sandbox
# or install it
$ pi install /path/to/agent-sandbox
```

The extension overrides `bash`, `read`, `write`, `edit`, `ls`, `find`, `grep`,
and `!` / `!!` user shell commands. It also adds:

- `/sandbox-status` — show VM, allow-file, and persistent state paths.
- `/sandbox-egress` — show recently denied network hosts.
- `sandbox_allow_host` — a tool the agent can call to request user approval for
  a blocked host. On approval, the extension writes the relevant host-controlled
  allow-file and refreshes the live allowlist; the VM itself still sees the
  project allow-file read-only.

Pi and other installed extensions still run on the host, so only tool effects
are sandboxed in this mode.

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
under `<data-dir>/claude-home/` (e.g. `~/.local/share/agent-sandbox/claude-home/`,
its `.claude` bound in as the guest's `~/.claude`), shared across every project
on this machine. It lives in the data dir — not cache or state — because it
holds your login and history and is worth preserving. It starts empty, so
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
   `<cache-dir>/images/<fingerprint>/` (regenerable, so it lives in the cache
   dir): `docker build` bakes Claude Code (the
   native binary, via the official installer), git, and ripgrep into
   `debian:trixie-slim` (no root needed), then gondolin turns it into VM assets
   with the kernel from Alpine's `linux-virt`.
2. A workspace lock is acquired under `<state-dir>/workspaces/<workspace-hash>/`
   so only one VM can mutate that workspace's persistent disk at a time.
3. For the current image asset build ID, agent-sandbox resumes
   `<state-dir>/workspaces/<workspace-hash>/images/<asset-build-id>/checkpoint.qcow2`
   when it exists, otherwise it boots from the base image. On shutdown the VM is
   checkpointed back to that file.
4. The VM boots with `/workspace` → your cwd and the sandbox Claude home → the
   guest's `~/.claude`. Runtime `HOME` is `/opt/agent-home`, which lives on the
   persistent root disk rather than gondolin's tmpfs `/root`.
5. `claude` runs as root in the guest with `IS_SANDBOX=1`. The sandbox
   `.claude.json` is written into the guest after boot and read back before
   shutdown.

## Customizing the guest image

You can usually install tools at runtime and let the workspace checkpoint keep
those changes. Use `image.json` when you want to bake common tools into the base
image, run extra build steps, or bake in env. It's folded into the image
fingerprint, so editing it rebuilds the image and usually starts a separate
persistent checkpoint for that new base. Two optional locations, merged user-then-project
(last `baseImage` wins):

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
