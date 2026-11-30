# h7: design

Universal, cross-repo agent workflow for Claude Code, packaged as the `h7` plugin from the H7KZ/Agents marketplace.
Settled in a grilling session on 2026-11-15. Research: `docs/research/`. Each decision has an ADR in `docs/adr/`.

> **Redesign accepted 2026-11-30, being built (grilling session, research `docs/research/2026-11-30-autonomous-goal-governance.md`).**
> [ADR 0016](adr/0016-autonomous-goal-driver.md): `/h7:goal <task>` replaces `/h7:work`: frozen criteria with h7-run, HEAD-bound evidence; risk-gated confirm; typed assumptions and attempts; test-integrity check; MCP verb guard; ship by risk class; script-generated report.
> [ADR 0017](adr/0017-native-gates-no-h7-in-repos.md): no h7 files in target repos; governance lives in AGENTS.md, native tool configs, CI and git hooks; h7 state per machine.
> Decisions 4, 5, 7, 11, 12 and 15 below are amended by those ADRs; the sections below describe the code as it is until each step lands.

## Goal

Trust agent output by investing in the agent's environment, not by reading every diff (Lauren Tan, "All Code Is Slop").
Every correction becomes a deterministic check. Verification evidence replaces line-by-line review.

## Workflow (`/h7:work <task>`)

1. **Research**: gather context; cited notes. Reuses mattpocock `research`.
2. **Grill**: user picks between real alternatives; prototype first if a run can answer it. Reuses mattpocock `grilling` / `grill-with-docs`; decisions land as ADRs.
3. **Implement**: staged commits that tell a story (failing regression test before fix, refactor before behaviour change); agent runs the code as it goes.
4. **Verify**: the testing bar below.
5. **Review**: independent reviewers, proven findings only.
6. **Loop** 4–5 until the done predicate holds.
7. **Ship**: PR or push (per repo), watch CI, failures re-enter the loop.

Every phase is also its own command: `/h7:setup`, `/h7:verify`, `/h7:review`, `/h7:ship`, `/h7:retro`, `/h7:improve`, and the opt-in `/h7:formal-create`, `/h7:formal-maintain`.

`/h7:verify` helpers (`plugins/h7/scripts/`): `verify-scope.ts` (changed files and line ranges vs merge base, JSON), `diff-coverage.ts` (lcov vs that scope: diff line and branch %, global-drop check), `verify-state.ts` (`.h7/verify.json`, one record per bar layer: pass, fail, na with reason), `verify-gate.ts` (Stop hook that blocks while that record is incomplete; fails open on internal error, ignores `stop_hook_active`, gives up after 5 blocks or 12 h; registered only from `/h7:work` and `/h7:ship` frontmatter).

`/h7:review` helpers (`plugins/h7/scripts/`): `review-lenses.ts` (verify-scope JSON in, `selected[]` and `skipped[]` out, every lens with a reason; `--all` forces all), `models.ts` (`reviewer --author <model>` resolves the reviewer model from `~/.h7/models.json`, `H7_HOME` override, missing or corrupt file means unconfigured, never writes; `cli` lists `codex` and `gemini` on PATH, detection only), `review-findings.ts` (`merge` parses reviewer reports, drops findings without command or output, dedupes by command or by place and title, ranks by severity then agreeing lenses; `keep` selects the ids the parent reproduced). Reviewers are the read-only agents `plugins/h7/agents/review-<lens>.md` (tools `Read, Grep, Glob, Bash`, enforced by the skill linter). Per-run files in `.h7/review/`.

`/h7:ship` helpers (`plugins/h7/scripts/`): `ci-verdict.ts` (pure: parses `gh pr view` and review-thread JSON, `triage` splits failures into rerun, real and stale-base, `decide` returns READY, WAITING or BLOCKED with blocker kinds merge-conflicts, review-threads, failing-checks, stale-base, merge-gate, status-query, draft, not-open), `ci-watch.ts` (CLI over `gh` through an injected runner; one rerun of failed jobs per workflow and check name per head commit, recorded in `.h7/ci-watch.json` at the repo root only after GitHub accepted it (an old failure shown before the new attempt completes, or a refused rerun on a running job, is WAITING), failing log excerpt for real failures, rebase advice for stale bases, BLOCKED when gh is missing or unauthenticated; exit 0 READY, 1 WAITING, 2 BLOCKED; never merges, rebases or pushes). Ported in design from pstack watch-pr. The skill reads ship mode and auto-merge from the Ship section of `docs/agents/verification.md` on the default branch (never the PR copy) and registers the verify Stop gate in its frontmatter.

`/h7:goal` integrity helper (`plugins/h7/scripts/integrity.ts`, ADR 0016 decision 6): `[--base <ref>] [--json]` compares each file changed since merge-base(base, HEAD) (committed, uncommitted and untracked) with its base text and reports `test-deleted`, `skip-added`, `assertions-reduced`, `threshold-lowered`, `suppression-added`, `snapshot-changed` and `expectation-edited` findings keyed `<rule>:<file>[:<line>]`; binary or over-2-MiB files are listed as `unreadable` (a finding for tests and threshold configs), findings cap at 200, keys in the user-approved `<stateDir>/goal/integrity-allow.json` move to `allowed` (read only, malformed is an error); exit 0 clean, 1 findings, 2 usage, git or allow-file error.

`/h7:work` helpers (`plugins/h7/scripts/`): `run-journal-core.ts` (pure: phases, run ids, redaction of strings, keys and secret-keyed values of any type, event lines with size caps, tolerant journal parser, count validation, round scores, progress verdict) and `run-journal.ts` (CLI: `start`, `append [--run <id>] <phase> <json|->`, `progress`, `show`). The journal is `.h7/runs/<id>/journal.jsonl`, id `YYYYMMDD-HHMMSS-<slug>`, recorded in `.h7/runs/CURRENT` (no `--run` and no CURRENT with several runs is an error, never a guess). Append-only JSONL of `{ts, phase, data}`, one O_APPEND write per line under 64 KiB, redacted before write, symlinks and hardlinks refused (a swap between check and open is a documented limit). `start` adds `.h7/` to the exclude file reported by `git rev-parse --git-path info/exclude` first and writes nothing when git cannot say. A round is closed by a `loop` event that must carry valid `failing` and `unresolved` counts (invalid counts are rejected on append and make a round unknown, never zero); its score is their sum; a round improves only when below the best earlier score (or zero), the first round counts as non-improving unless zero; `progress` exits 1 with `stop` after 5 consecutive non-improving rounds (`--limit` can only lower that) and cross-checks `.h7/verify.json` and `.h7/review/proven.json`, never reporting `clean` while they disagree. The skill reads `skills/{verify,review,ship}/SKILL.md` by path and registers the same Stop gate as ship.

`/h7:retro` helper (`plugins/h7/scripts/retro-rows.ts`): `signals` (verify failures, unresolved findings, non-improving rounds, decisions and notes from the newest `.h7/runs/*/journal.jsonl`; links skipped), `propose` (validated all or nothing, redacted, numbered `r1..`, kept in `.h7/retro/rows.json`, git-excluded), `list`, `reject`, `apply <id>... [--file] [--create] [--write]` (only existing `.md` files outside `.git`; dry run unless `--write`; adds rows only to the Rule <-> enforcer table, keeps the rest byte for byte, never grows `AGENTS.md` past 150 lines, writes through the symlink-safe atomic writer of `setup-files.ts`). Row kinds follow the fix hierarchy (architecture, types, lint, test, prose). The skill asks row by row and commits each approved row on its own.

`/h7:improve` helper (`plugins/h7/scripts/proposals.ts`): `add`, `list`, `show`, `accept`, `reject` over `<H7_HOME or home>/.h7/proposals/<id>.json`. Ids are run-id-shaped single path segments, files and directory are owner-only, linked `.h7` or queue directories are refused, every string is redacted before write, a decision is made once. Only the skill's explicit "implement" step touches code, only in this repo, on a branch; accepted proposals stay `accepted` (the pull request is the record).

`/h7:formal-create` and `/h7:formal-maintain` (opt-in) keep models in `docs/formal/<name>/` with a `model.json` manifest (`name`, `kind` tla or statechart, `spec`, optional `config`, `check`, `sources` globs, `sync` commit). Helper `plugins/h7/scripts/formal-drift.ts`: `check` diffs the sync commit against the working tree (plus untracked files) and reports per model `in-sync`, `drifted` (covered files changed, renames matched by old and new path), `unknown-sync` or `invalid` (including source globs that match no tracked file); exit 0, 1, 2 (no models found is exit 1 with `status: "no-models"`, never in sync; a model directory that is a symlink or lacks `model.json` is `invalid`). The skill treats `check` commands as untrusted repo data: shown verbatim, run only after a yes. `stamp <name>` sets `sync` to HEAD atomically. Globs support `*`, `**`, `?` only.

## Decisions

| # | Area | Decision |
|---|---|---|
| 1 | Harness | Claude Code first-class (hooks, subagents, plugin). Skills stay Agent-Skills-spec-portable so Cursor/Codex can read SKILL.md text. |
| 2 | pstack | Borrow patterns, write own skills. Port real code (watch-pr, check-plan) with MIT attribution. mattpocock/skills stays an external dependency. |
| 3 | Sync | Repo is a plugin marketplace (`h7kz`) with one plugin `h7`. No `version` in manifest (commit SHA = version). Authoring machine adds marketplace from the local dir (live). Other machines add `H7KZ/Agents` with `autoUpdate: true`. Bootstrap (`install.ps1` / `install.sh`) wires it, installs mattpocock from `claude-plugins-official`, removes stale duplicates. |
| 4 | Per-repo state | Committed in each target repo, written by `/h7:setup`: `docs/agents/verification.md`, `.claude/skills/verify-<app>/` (recipe + feature map), `AGENTS.md` section (principles, rule↔enforcer table, commands), `CLAUDE.md` containing `@AGENTS.md`. |
| 5 | Invocation | Driver `/h7:work` + standalone phase skills. All h7 skills `disable-model-invocation: true`; nothing auto-triggers. The driver loads phase skills by reading `${CLAUDE_PLUGIN_ROOT}/skills/<phase>/SKILL.md` (model cannot invoke user-only skills). |
| 6 | Hooks | (a) Global safety guard (PreToolUse, always on). (b) Verification Stop gate registered by `/h7:work` and `/h7:ship` frontmatter only. (c) No global format-on-edit. Rules only, no LLM judge; near-misses logged (secrets redacted) for promotion. Guard internal errors or unresolvable targets (brace/variable expansion) fail to *ask*, never allow. The guard is a safety floor against agent accidents, not a sandbox: git failures and indirection (pipes into shells, xargs, iex, variable command words, aliases) ask; only clearly destructive, resolvable cases block. Ask mode per machine (`H7_GUARD_ASK` env or `~/.h7/guard.json` `{"ask": "prompt"|"allow"|"deny"}`): `allow` for fully autonomous machines (blocks still block), `deny` turns asks into blocks. `~/.h7` is owner-only: file tools resolving into it and shell commands naming it block. Dirty-tree destructive git is not a block: the guard saves a recovery commit under `refs/h7/backup/` (temporary index inside `.git`, worktree and index untouched, last 20 kept) and allows; any failed step, or ignored files at stake (`clean -x`), keeps the block. Unattended runs (`start --unattended` in the run journal, or `H7_UNATTENDED=1`) turn prompts into immediate denies that the agent parks (`run-journal.ts park`) and reports at the end; stricter only (user ask mode, bypass-derived allow and blocks win; `start` inherits the flag; file tools cannot edit the journal of an unattended run). Goal runs (ADR 0016) add askOrBlockUnattended decisions, asked attended and blocked unattended whatever the ask or permission mode: MCP tool calls classified by verb in the tool name (`rules-mcp.ts`; the hook matcher includes `mcp__.*`), terraform/tofu/pulumi infra verbs anywhere in the arguments, production targets (`rules-prod.ts`: prod contexts, profiles, stages and stacks on cloud CLIs, PROD-named or prod-valued environment variables, database clients on non-local hosts; reads included), and deletes or moves of files listed in the goal deletion baseline (`rules-baseline.ts`, read from disk, never via git). Goal records under `.h7/goal` are written only by `goal.ts`; agent runs of `goal.ts confirm` and `config --set` block (the person runs them with `!` in the prompt). Threat model: accidents, not a malicious agent (one could still disable the plugin in settings.json); shell-text matching is best-effort by design. |
| 7 | Testing bar | Scope = what the change touches, never the whole repo. All layers that suit the work: lint, types, unit, 100% diff line+branch coverage with no global drop, mutation ≥80% on changed files every run, written edge-case matrix, property-based, e2e via the repo verify skill, Bombadil for web/TUI, regression test per bug (committed failing first). Each layer passes or is N/A with a reason. Thresholds overridable in `verification.md`. |
| 8 | Repo memory | `AGENTS.md` (≤150 lines, always loaded), `CONTEXT.md` (domain glossary), `docs/adr/`, run journal `.h7/runs/<id>/journal.jsonl` (append-only, redacted) excluded via `.git/info/exclude` (local only). |
| 9 | Formal verification | Proposed by the driver when the change touches concurrency, ordering, multi-device state, state machines or invariant-heavy algorithms; user decides. Each check records covered files + sync commit, must be shown failing on a broken variant, TLA+ results rendered as statecharts. Toolchain on demand. |
| 10 | Review | Fresh-context subagent reviewers, one lens each: spec, standards, adversarial, security, performance, test quality, architecture/simplicity. Driver picks relevant lenses and logs skips. Finding survives only with command + output the parent reruns. Reviewer model ≠ author model (per-machine model-roles config). Optional cross-vendor reviewer if `codex`/`gemini` is installed, used only after asking (the diff leaves the machine). Reviewer model comes from `~/.h7/models.json` `reviewer`; if unset or equal to the author the driver asks and logs "not independent". |
| 11 | Loop termination | Done = all bar layers pass/N-A, zero proven findings, no open user decisions, full local check suite green. Predicate never relaxed (weakening a test is a user decision). Brake: 5 consecutive non-improving rounds (a round must beat the best earlier score; score = failing verify layers + unresolved proven findings, computed and cross-checked against the verify record by `run-journal.ts progress`) → stop and report. |
| 12 | Ship | Ship mode per repo (`pr` / `push`), overridable per run. Repo's commit convention, else Conventional Commits. PR body: Why / What changed / Scope / Blast radius / Verification / Review / Decisions. CI watcher CLI (GitHub only for now, verdict model provider-agnostic): READY / WAITING / BLOCKED with blocker kinds; triage flake (1 rerun) vs stale base vs real failure. Never merges unless the repo opts in. |
| 13 | Runtime | Hooks and CLIs in TypeScript run by Node ≥22.18 type stripping, zero dependencies, tests on `node:test`. This repo CI runs ubuntu (Node 22.18 and 24) and windows (24) only, to save runner minutes. |
| 14 | Learning loop | `/h7:retro`: proposes checks for the target repo (architecture → types → lint → test → prose), each proven against a real past mistake, user approves row by row, separate commits. h7 improvements queue in `~/.h7/proposals/`; `/h7:improve` in this repo drafts them, user approves. |
| 15 | Build order | foundation → setup → verify → review → ship → driver → learning. First real target: a real web project. |

## Workspace mode

For team repos where h7 is one developer's personal workflow, `.h7-workspace.json` (version 1, `stateDir`, `repos{path:{base,verification,prTemplate,ship,autoMerge}}`, `memory{agents,glossary,adr}`, optional `scratch`) in an ancestor directory moves every h7 file out of the repo. One module, `scripts/workspace.ts`, owns discovery and every script uses it: `stateDir`, `settings`, `base`, `memory`. Rules:

- Discovery walks from the real repo root up to, not including, the real home. A repo outside home gets no workspace mode. The nearest marker that lists the repo wins; a marker that is a symlink, too big, malformed, owned by someone else or group/world writable (POSIX) is an error, never a silent fallback. No marker: behaviour is unchanged (state in the repo, git-excluded).
- In workspace mode nothing is written in the repo: no state dir, no exclude edit, no branch, no worktree (the coverage baseline is `git archive | tar -x` in the OS temp dir, `baseline-tree.ts`). Tests with real git repos assert `status --ignored`, the exclude file and `worktree list` are unchanged.
- Base branch: `repos.<r>.base`, else `origin/HEAD`, else `origin/main`, `origin/master`, `main`, `master`, `origin/develop`, `develop`.
- Trust: the marker can widen the guard (scratch) and set push and auto-merge, so those three apply only when the sha256 of its exact text is recorded in the owner-only `workspaces.json` under the user `.h7` home dir (written by `workspace.ts trust`, which the person runs in their own terminal: a random code is shown and read only on the controlling terminal device, never stdout/stderr/stdin; the guard also blocks agent commands naming it; see SECURITY.md for why a TTY is not a boundary), ownership is verified (POSIX; unverifiable on Windows, so off there), the marker sits strictly above the repo and lists it, and neither its directory nor the scratch dir lies in or holds a git work tree. Untrusted or changed: paths, base and memory names still work, and `doctor` says what to run. The guard blocks agent writes to the marker.
- Guard: `wsl.exe` with `--exec`/`-e` is exact argv and scanned like the direct command (`bash -lc 'x'` as `bash -c 'x'`); `--`, a bare command, `--exec` with nothing, or an unknown option asks (the unquoted joined line is also scanned so a block still wins). Deletes strictly inside the trusted scratch dir count as inside the repo; hard blocks elsewhere are unchanged.
- Doctor validates the marker (repos exist and are git repos, referenced files exist, no repo holds its own state dir or `docs/agents/`), reports the trust state, detects unmarked copies of mattpocock skills by name and content similarity, and warns when the reviewer model equals the author model.

## Repo layout

```
.claude-plugin/marketplace.json     marketplace "h7kz" → plugins/h7
plugins/h7/
  .claude-plugin/plugin.json        name "h7", no version
  skills/<name>/SKILL.md            phase skills (+ references/, scripts/)
  agents/*.md                       reviewer subagents
  hooks/hooks.json                  global hooks (safety guard)
  scripts/*.ts                      hook + CLI implementations
  test/                             node:test suites
bootstrap/install.ps1, install.sh   machine setup
scripts/                            repo tooling (skill linter, …)
docs/design.md, docs/adr/, docs/research/
.github/workflows/ci.yml            3-OS CI
AGENTS.md, CLAUDE.md                rules for agents working on this repo
```

## Per-machine state (never committed)

- `~/.h7/models.json`: role → model (author, reviewer, verifier, cheap worker). Skills fall back to defaults.
- `~/.h7/proposals/`: improvement queue.
- `~/.h7/guard.log`: safety-guard near-misses.
