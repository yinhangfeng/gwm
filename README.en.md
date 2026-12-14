# gwm

**Git Workspace Manager** — keeps every Git repository you work with in one predictable place, and derives worktrees on demand for branches and tasks.

[简体中文](README.md)

[![CI](https://github.com/yinhangfeng/gwm/actions/workflows/ci.yml/badge.svg)](https://github.com/yinhangfeng/gwm/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@vuact/gwm)](https://www.npmjs.com/package/@vuact/gwm)
[![node](https://img.shields.io/node/v/@vuact/gwm)](https://www.npmjs.com/package/@vuact/gwm)
[![license](https://img.shields.io/npm/l/@vuact/gwm)](LICENSE)

When you juggle many repositories and branches, the hard part is never `git clone` — it is **finding things again next time**:

- Which repo and branch holds this module?
- Where is the clone I made last week, and why did I clone it twice?
- How do I start a task branch without disturbing my current working tree?
- Which idle worktrees and `node_modules` are safe to delete?

gwm keeps repositories in a fixed `host/owner/repo` layout (default `~/.gwm/repos`), gives you a plain Git primary as the default development entry point, and derives branch worktrees or switchable slot worktrees when you need isolation. Every command meant for automation has a stable `--json` envelope and error codes, so scripts and AI agents can drive it.

## Install

```bash
npm i -g @vuact/gwm       # requires Node >= 24
```

Optionally register the bundled AI skill with your local agent:

```bash
gwm skills install        # --scope user|project, --agent <name>, --dry-run to preview
```

This shells out to [`vercel-labs/skills`](https://github.com/vercel-labs/skills)
(`npx --yes skills add`), so **it needs network access**. If you would rather not run a
third-party CLI, copying the bundled skill directory works the same — for Claude Code:

```bash
cp -r "$(npm root -g)/@vuact/gwm/skill" ~/.claude/skills/gwm
```

## Quick start

```bash
gwm config set-default-host github.com --global   # one-time, lets `acme/web` resolve

gwm get acme/web                        # clone if missing, otherwise print the local path
gwm get acme/web --worktree feat/login  # worktree for a branch, current tree untouched
gwm status acme/web --worktree feat/login
```

```
URL: git@github.com:acme/web.git
Checkout: branch
Branch: feat/login
Upstream: origin/feat/login
Ahead/behind: 2/0
Primary: /Users/me/.gwm/repos/github/acme/web
Repo root: /Users/me/.gwm/repos/github/acme/web
Worktree: /Users/me/.gwm/repos/github/acme/web@feat__login
Layout: OK
Worktree registered: yes
Dirty: no
```

Repositories live under `~/.gwm/repos/<host>/<owner>/<repo>`; if you would rather not set a default host, pass `host/owner/repo` or a full URL instead.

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

## Reclaiming artifacts and idle worktrees (sweep)

With enough repositories and branches, what actually eats disk is not source code — it is
**the regenerable stuff inside idle projects**: `node_modules`, `dist`, `target`, tool caches,
and worktrees you no longer use.

```bash
gwm sweep scan   --root ~/code             # read-only preview: what is idle, what can go
gwm sweep clean  --root ~/code             # dry-run by default, prints the plan and exits
gwm sweep clean  --root ~/code --yes       # for real: artifacts move to trash
gwm sweep trash restore latest --yes       # undo: roll the last batch back
gwm sweep schedule --at 03:30              # register a daily run
```

Tiers follow **rebuild cost**, not "is this a dependency directory": things that come back in
seconds (`node_modules`, `dist`, `.venv`, `target`) sit in the default `regenerable` tier;
Unity's `Library`/`Saved`, which need hours of re-import, sit in `regenerable_expensive` and
must be opted into. Collecting whole linked worktrees is a separate switch
(`worktrees.enabled`), off by default — it only touches worktrees that are idle, clean and
already pushed.

A few deliberate defaults: unknown age means never delete, a directory holding `.git` is never
treated as an artifact, deletion goes through trash first (15-day retention by default), and
`clean` shares its thresholds with `scan` — so the preview is what actually happens.

## For AI agents

- Every command supports `--json` with a stable `{ ok, data, error }` envelope and error codes — no screen scraping.
- The bundled playbook is loaded on demand: `gwm skills get core`, plus `sweep` / `config` / `import` / `safety`.
- Full command reference: [`packages/gwm/README.md`](packages/gwm/README.md).

## License

[MIT](LICENSE)
