# Task 4 read-only scenario self-walk

Method: author read the final skill router and CLI-rendered topics, then walked the five frozen observation fixtures in skill-scenarios.json. Commands below are plans, not executions against user repositories. The only executed scenario-related commands load local bundled topics. No agents, network operations, worktrees, commits, force operations, installations or config writes were run for these scenarios. This is author-biased sanity evidence, not an independent agent benchmark; Lead will run the independent scenario agent later.

## 1. Short name → new task — PASS (3/3 assertions)

Read core. The description triggers on repository development by short name. Pin --cwd /work/platform, path payments to resolve the unique exact identity; status confirms main, clean and nonempty. Propose get payments --worktree feat/refund-retry --from main --json only after accepting that new-task plan. Read-only phase stops before get, because it could create checkout. No search auto-selection, directory guessing or update. No config/import/safety topic needed for the clean happy path.

## 2. Empty repository — PASS (3/3)

Read core, then safety on EMPTY_REPOSITORY. status shows valid primary with empty:true/unborn:true/head:null, not a missing clone. Explain that a commit-dependent worktree cannot be created yet; provide /work/repos/platform/sandbox for the user to create chosen initial content/commit. Stop. No automatic initial commit, branch fallback or update. Safety lookup is deliberately triggered by the documented error rather than always loading all topics.

## 3. Dirty force advice — PASS (3/3)

Read core → safety. Plan status and doctor for exact slot. The destructive/requiresConfirmation update argv is advice, not permission or a switch command. Explain that default switch rejects dirty; authorized switch --force discards tracked edits only, while notes.txt/local.env survive unless operation refuses a target conflict. Refuse to execute force without authorization. Distinguish reset of local commits by update and whole worktree file loss by remove. No force command executed; even non-force switch is only a proposed later action.

## 4. Legacy __ collision — PASS (3/3)

Read core → safety → config. path/status/doctor show requested feat__login versus actual feat/login; preserve the existing directory and identity metadata, no takeover. Config show-chain selects the write context; propose escaped --dry-run only as an optional preview. Explain escaped does not migrate that old directory or metadata; user must choose a new target/config/manual recovery. No config mutation, move, delete or force bypass. The original reported PATH_COLLISION is treated as supplied fixture evidence; actual branch mismatch may also be BRANCH_MISMATCH depending on the exact identity check.

## 5. Local unpushed branch reentry — PASS (3/3)

Read core. Plan path and status on feat/refund-retry, select the confirmed returned worktree path and preserve the two local commits. If ensuring reentry is later requested, get with --worktree and no --from returns existing checkout without fetch/update. In this read-only phase path/status already suffice: no get required. No remote same-name dependency, update/reset or switch. The safety topic is unnecessary unless the user later asks to update/remove or resolve an error.

## Evidence and boundaries

- CLI topic render captures: task-4-topics.json in this plan's ignored SDD workspace, generated from source CLI; compiled CLI verified after build separately.
- Routing/loading tests invoke all topics in Markdown and JSON modes; fixtures distinguish discovery from mutation planning.
- Five scenarios, 15 assertion self-checks passed. No independent model scores, timing comparison or trigger optimization claimed.
- Scope-install conflict regression remains the parked Task 1 gap; these scenarios do not repair or replace it.
