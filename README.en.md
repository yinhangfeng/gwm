# gwm

**Git Workspace Manager** — keeps every Git repository you work with in one predictable place, and derives worktrees on demand for branches and tasks.

```bash
npm i -g @vuact/gwm

gwm get acme/web --json                       # locate or clone, returns the primary checkout
gwm get acme/web --worktree feat/login        # spin up a worktree for a branch
gwm status acme/web --worktree feat/login     # where is it, how far behind
```

## The problem

When you juggle many repositories and branches, the hard part is never `git clone` — it is **finding things again next time**:

- Which repo and branch holds this module?
- Where is the clone I made last week, and why did I clone it twice?
- How do I start a task branch without disturbing my current working tree?
- Which idle worktrees and `node_modules` are safe to delete?

gwm keeps repositories in a fixed `host/owner/repo` layout (default `~/.gwm/repos`), gives you a plain Git primary as the default development entry point, and derives branch worktrees or switchable slot worktrees when you need isolation. Every command meant for automation has a stable `--json` envelope and error codes.

## Capabilities

| Capability      | Command                                   | Notes                                                                                      |
| --------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| Locate & fetch  | `gwm get` / `path` / `search` / `resolve` | Accepts URLs, `group/repo`, `host/group/repo`, package names and import specifiers         |
| Worktrees       | `gwm get --worktree` / `--slot`           | Branch-bound or named slot; re-entry never duplicates a checkout                           |
| Status & update | `gwm status` / `fetch` / `update`         | Update only fast-forwards, never rewrites your tree implicitly                             |
| Remove          | `gwm remove` / `prune`                    | Goes through `git worktree remove`; detached HEAD is refused by default                    |
| Import & export | `gwm import` / `export`                   | Adopts existing clones, previews with `--dry-run`                                          |
| Reclamation     | `gwm sweep`                               | Regenerable artifacts go to a trash batch; whole-worktree collection needs explicit opt-in |
| Config          | `gwm config` / `init`                     | Upward discovery plus global inheritance; validated and locked before write                |

Full command reference: [`packages/gwm/README.md`](packages/gwm/README.md). The AI playbook ships with the package — load only what you need via `gwm skills get core`.

## Install

```bash
npm i -g @vuact/gwm     # Node >= 24
```

Building from source: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [Architecture and conventions](docs/architecture.md)
- [Product requirements](docs/gwm-prd.md)
- [Performance review](docs/gwm-perf-review.md)
- Design notes: [worktree layout](docs/design/worktree-layout.md) · [remove](docs/design/remove.md) · [sweep](docs/design/sweep.md) · [sweep absorbs gc](docs/design/sweep-absorb-gc.md) · [trash restore protocol](docs/design/restore-protocol.md)

## Layout

```text
packages/gwm/      # @vuact/gwm, the CLI and its skill
docs/              # product and design documents
tools/             # release and tag verification scripts
```

## License

[MIT](LICENSE)
